(function () {
  const UI_BOOT_VERSION = '20261104-persistent-report-columns-v1';
  const uiBootStartedAt = Date.now();
  const uiBootRoot = window.__DAKSH_DASHBOARD_BOOT__ || (window.__DAKSH_DASHBOARD_BOOT__ = {
    startedAt: new Date(uiBootStartedAt).toISOString(),
    markers: []
  });

  function errorDetails(error) {
    return {
      message: error && error.message ? error.message : String(error),
      status: error && error.status,
      stack: error && error.stack
    };
  }

  function bootMark(level, label, details = {}) {
    const entry = {
      label,
      ms: Date.now() - uiBootStartedAt,
      details
    };
    if (!Array.isArray(uiBootRoot.markers)) uiBootRoot.markers = [];
    uiBootRoot.markers.push(entry);
    if (level === 'error') console.error(`[DAKSH_UI_BOOT] ${label}`, entry);
    else if (level === 'warn') console.warn(`[DAKSH_UI_BOOT] ${label}`, entry);
  }

  const bootLog = (label, details = {}) => bootMark('log', label, details);
  const bootWarn = (label, details = {}) => bootMark('warn', label, details);
  const bootError = (label, details = {}) => bootMark('error', label, details);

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

  function storageGet(key) {
    try {
      const sessionValue = window.sessionStorage ? sessionStorage.getItem(key) : null;
      if (sessionValue !== null) return sessionValue;
      return window.localStorage ? localStorage.getItem(key) : null;
    } catch (error) {
      bootWarn('browser storage read failed', { key, error: errorDetails(error) });
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      if (window.localStorage) localStorage.setItem(key, value);
    } catch (error) {
      bootWarn('localStorage write failed', { key, error: errorDetails(error) });
    }
  }

  function updateRotatedAuthToken(token) {
    const value = String(token || '').trim();
    if (!value) return;
    state.token = value;
    try {
      if (window.sessionStorage?.getItem('dakshSessionPersistence') === 'session'
        || window.sessionStorage?.getItem('dakshToken') !== null) {
        window.sessionStorage?.setItem('dakshToken', value);
      } else {
        storageSet('dakshToken', value);
      }
    } catch (_) {
      storageSet('dakshToken', value);
    }
  }

  function storageRemove(key) {
    try {
      if (window.localStorage) localStorage.removeItem(key);
      if (window.sessionStorage) sessionStorage.removeItem(key);
    } catch (error) {
      bootWarn('browser storage remove failed', { key, error: errorDetails(error) });
    }
  }

  function readStoredJson(key) {
    const raw = storageGet(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (error) {
      bootError('localStorage JSON parse failed', {
        key,
        rawPreview: raw.slice(0, 120),
        error: errorDetails(error)
      });
      return null;
    }
  }

  bootLog('ui.js executing', {
    version: UI_BOOT_VERSION,
    href: window.location.href,
    readyState: document.readyState,
    tokenPresent: Boolean(storageGet('dakshToken')),
    userPresent: Boolean(storageGet('dakshUser')),
    socketIoPresent: Boolean(window.io)
  });

  window.addEventListener('error', (event) => {
    bootError('window error observed by ui.js', {
      message: event.message,
      source: event.filename,
      line: event.lineno,
      column: event.colno,
      error: event.error ? errorDetails(event.error) : null
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    bootError('unhandled promise rejection observed by ui.js', errorDetails(event.reason));
  });

  const ACTIVE_DEALER_KEY = 'dakshActiveDealerId';

  function userScopedStorageKey(baseKey, user = null) {
    const currentUser = arguments.length > 1 ? (user || {}) : (state.user || readStoredJson('dakshUser') || {});
    const keyPart = String(currentUser.id || currentUser.username || currentUser.email || currentUser.name || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_');
    return keyPart ? `${baseKey}:${keyPart}` : baseKey;
  }

  const storedUser = readStoredJson('dakshUser');
  const storedRole = String(storedUser?.role || '').trim().toLowerCase().replace(/[\\s-]+/g, '_');
  const storedUserIsAdmin = ['admin', 'super_admin'].includes(storedRole);

  const state = {
    token: storageGet('dakshToken') || '',
    user: storedUser,
    // Admin dealer lists are global and must be loaded from the server. Do not
    // render an old cached dealer selection while the live dealer list loads.
    activeDealerId: storedUserIsAdmin ? '' : String(storageGet(userScopedStorageKey(ACTIVE_DEALER_KEY, storedUser)) || storageGet(ACTIVE_DEALER_KEY) || '').trim().toUpperCase(),
    assignedDealers: storedUserIsAdmin ? [] : (readStoredJson('dakshAssignedDealers') || []),
    dealers: [],
    users: [],
    dealerMasterSelected: new Set(),
    dealerMasterPage: 1,
    dealerMasterSort: { key: 'dealerCode', direction: 'asc' },
    categories: [],
    reportProductGroups: [],
    reportProductSubGroups: [],
    reportGroupSubGroups: {},
    autoSyncTimer: null,
    barcodeSyncTimer: null,
    dashboardFallbackTimer: null,
    dashboardRefreshTimer: null,
    dashboardLoadPromise: null,
    dashboardLoadRequestId: 0,
    dashboardAbortController: null,
    dashboardTopBinsAbortController: null,
    dashboardLoaded: false,
    dashboardLoadedScopeKey: '',
    dashboardLoadScopeKey: '',
    dashboardLastLoadedAt: 0,
    dashboardVisibilityListenerAttached: false,
    dashboardStats: {},
    scanRefreshTimer: null,
    scanRefreshInFlight: false,
    scanRefreshQueued: false,
    scanBinValidationRequests: new Map(),
    barcodeBinValidationError: '',
    barcodeBinValidationPending: false,
    barcodeBinValidationPendingKey: '',
    deviceRefreshTimer: null,
    lastRealtimeAt: 0,
    dashboardFallbackBusy: false,
    recentRealtimeScanIds: new Set(),
    dealerStockUploadId: '',
    dashboardProductGroupRows: [],
    dashboardProductGroupCache: new Map(),
    dashboardProductGroupLoadPromise: null,
    dashboardProductGroupLoadRequestId: 0,
    dashboardProductGroupAbortController: null,
    dashboardProductGroupLoadedAt: 0,
    selectedProductGroupSummary: null,
    productGroupDetailRows: [],
    productGroupDetailTotals: null,
    adminDeleteRows: [],
    adminDeleteSelectedIds: new Set(),
    adminDeleteLastPreview: null,
    locationDeleteLastCount: null,
    auditBackups: [],
    auditRestoreSessionId: '',
    auditRestorePollTimer: null,
    syncInProgress: false,
    deviceId: storageGet('dakshDeviceId') || '',
    activeDeviceCount: 0,
    serverInfo: null,
    lastSyncStatus: {},
    lastSyncResponse: null,
    lastReportType: '',
    reportLoaded: false,
    reportHasRun: false,
    reportLoading: false,
    reportLoadRequestId: 0,
    reportAbortController: null,
    reportCache: new Map(),
    reportSearchTimer: null,
    reportAutoLoadTimer: null,
    reportRealtimeTimer: null,
    reportStaleNoticeAt: 0,
    reportTableRows: [],
    reportTableColumns: [],
    reportTableTotalRows: 0,
    reportTableGrandTotal: null,
    reportTableSummary: null,
    reportTableSections: null,
    localPartsReportPage: 1,
    localPartsReportTotalPages: 1,
    localPartsReportStale: false,
    reportFilterSettings: {},
    reportFilterSettingsLoaded: new Set(),
    reportFilterDropdownsLoadedAt: 0,
    effectiveAccess: {},
    effectiveAccessLoaded: false,
    smartBinSettings: { enabled: true, allowMultipleLocations: true, requireReason: true, maxAllowedLocationsPerPart: 3 },
    smartBinSettingsLoaded: false,
    smartBinSettingsSaving: false,
    sessionSettings: { automaticRecoveryEnabled: true, heartbeatIntervalSeconds: 15, sessionExpiryTimeoutSeconds: 60, activityMonitoringEnabled: true },
    sessionSettingsLoaded: false,
    reportSort: { reportType: '', key: '', direction: 'asc' },
    scanHistorySort: { key: 'time', direction: 'desc' },
    dashboardDealerCode: '',
    dealersLoadPromise: null,
    dealersLoadedAt: 0,
    reconLoaded: false,
    reconRefreshTimer: null,
    reconRows: [],
    reconPage: 1,
    reconPageSize: 10,
    reconDashboardStats: null,
    reconLastUpdatedAt: null,
    reconDashboardDrilldown: '',
    catalogueFailureDownloadId: '',
    catalogueUploadSessionId: '',
    catalogueUploadInFlight: false,
    auditPriceRefreshInFlight: false,
    auditPriceScopeLoading: false,
    catalogueUploadProgress: { stage: '', percent: 0, message: '', processedRows: 0, totalRows: 0, savedRowsCount: 0, failedRowsCount: 0, duplicateRowsCount: 0 },
    masterUploadHistory: { uploadId: '', status: '', page: 1, limit: 50, search: '', batchSearch: '', batchesPage: 1, from: '', to: '', batchStatus: '' },
    masterPriceHistory: { page: 1, limit: 50, search: '', from: '', to: '' },
    masterCatalogueCount: 0,
    partMasterExportInFlight: false,
    masterSearch: { q: '', page: 1, limit: 10, total: 0, sort: 'partNumber', direction: 'asc' },
    partSearchRequestId: 0,
    masterSearchRows: [],
    partMasterSelected: new Set(),
    activeAudit: null,
    auditPackInProgress: false,
    auditPackProgress: { stage: 'idle', percent: 0, message: '', activeStep: 0, status: 'idle' },
    auditPackAbortController: null,
    auditPackTimer: null,
    auditPackCloseTimer: null,
    auditPackRequestId: 0,
    auditPackSettings: null,
    binTransferParts: [],
    binTransferLoadedParts: [],
    binTransferPartDrafts: new Map(),
    binTransferDestinationBins: [],
    binTransferExplicitDestinationBin: '',
    binLabelBins: [],
    binLabelParts: [],
    binLabelSelectedKeys: new Set(),
    binLabelPreviewItems: [],
    binLabelSettings: null,
    plainBinLocations: [],
    plainBinSelectedBins: new Set(),
    binMasterRows: [],
    binMasterPage: 1,
    binMasterTotal: 0,
    binMasterTotalPages: 1,
    binMasterSelectedBins: new Map(),
    binWorkspaceMode: 'binTransferMainTab',
    barcodeAutoSaving: false,
    barcodeCaptureQueue: [],
    barcodeLastCaptureKey: '',
    scanHistoryPage: 1,
    scanHistoryAbortController: null,
    // The history table is paginated in the barcode workspace.  Keep this
    // intent separately from the rendered checkboxes so Select All applies
    // to the entire filtered result, not only the current page.
    scanHistorySelectAllMatching: false,
    barcodeLastRaw: '',
    barcodeLastAt: 0,
    barcodeScanLocks: new Map(),
    barcodeDuplicateLocks: new Map(),
    partMasterLookupCache: new Map(),
    partMasterLookupPromise: new Map(),
    barcodeManualMoqLookupRequestId: 0,
    barcodeManualMoqLookupTimer: null,
    barcodeServerDuplicateChecks: new Map(),
    scanStreamRecords: [],
    localPartPage: 1,
    localPartTotalPages: 1,
    localPartEditingId: '',
    localPartHistoryLoaded: false,
    localPartRows: [],
    localPartFilterTimer: null
  };
  const $ = (selector, root = document) => {
    const found = root.querySelector(selector);
    if (found || root.id !== 'barcodeScanForm') return found;
    return Array.from(root.elements || []).find((field) => field.matches?.(selector)) || null;
  };
  const $$ = (selector, root = document) => {
    const found = Array.from(root.querySelectorAll(selector));
    if (root.id !== 'barcodeScanForm') return found;
    const controls = Array.from(root.elements || []).filter((field) => field.matches?.(selector));
    return Array.from(new Set(found.concat(controls)));
  };

  // The Print Bin Label dealer select gets one scoped SVG chevron from
  // /js/select-system.js; the Select Bin(s) trigger owns its own single icon.

  function clean(value) {
    return String(value ?? '').trim();
  }
  if (typeof window.clean !== 'function') window.clean = clean;
  const cleanId = (value) => String(value || '').trim();
  let deleteModalResolver = null;
  let deleteModalDetails = { reason: '', remarks: '' };
  const SYNC_QUEUE_KEY = 'dakshInventorySyncQueue';
  const SYNC_LOG_KEY = 'dakshInventorySyncLog';
  const CONNECTION_LOG_KEY = 'dakshInventoryConnectionLog';
  const LAST_SYNC_KEY = 'dakshLastSyncTime';
  const AUTO_SYNC_KEY = 'dakshAutoSyncEnabled';
  const REPORT_LAYOUT_KEY = 'dakshReportLayoutPrefs';
  const REPORT_COLUMN_SETTINGS_KEY = 'dakshReportColumnSettings';
  const REPORT_TAB_WIDTHS_KEY = 'dakshReportTabWidthsSession';
  const ACTIVE_VIEW_KEY = 'dakshActiveView';
  const REPORT_STATE_KEY = 'dakshLastReportState';
  const REPORT_SCAN_MODE_DEFAULT_VERSION = 4;
  const REPORT_FILTER_DEFAULTS = ['dealer', 'dateRange', 'scanType', 'scanStatus', 'userName', 'syncStatus'];
  const REPORT_FILTER_DEFAULTS_BY_TYPE = {
    'historical-audit-data': ['dealer', 'dateRange', 'partNumber', 'binLocation'],
    'new-part-identification': ['dealer', 'dateRange', 'partNumber', 'binLocation', 'userName', 'newPartSource', 'verificationStatus', 'comparisonScope'],
    'scan-register': ['dealer', 'dateRange', 'scanType', 'scanStatus', 'userName', 'deviceName', 'syncStatus', 'entryMode'],
    'partwise-inventory-audit': ['dealer', 'dateRange', 'productCategory', 'productGroup', 'productSubGroup', 'partNumber', 'binLocation', 'varianceType', 'scanModeOptions'],
    short: ['dealer', 'dateRange', 'productCategory', 'productGroup', 'productSubGroup', 'partNumber', 'binLocation'],
    excess: ['dealer', 'dateRange', 'productCategory', 'productGroup', 'productSubGroup', 'partNumber', 'binLocation'],
    movement_wise_stock_analysis: ['dealer', 'audit', 'binLocation', 'productCategory', 'partNumber', 'movementStatus'],
    damage: ['dealer', 'dateRange', 'scanType', 'productCategory', 'productGroup', 'productSubGroup', 'partNumber', 'binLocation'],
    'product-group-summary': ['dealer'],
    'multiple-bin-location-alert': ['dealer', 'audit', 'dateRange', 'partNumber', 'binLocation', 'userName'],
    'local-parts': ['dealer', 'audit', 'dateRange', 'partNumber', 'userName', 'status'],
    
  };
  const REPORT_FILTER_OPTIONS = [
    ['newPartSource', 'New Part Entry Source'],
    ['verificationStatus', 'New Part Verification'],
    ['comparisonScope', 'New Part Comparison Scope'],
    ['dealer', 'Dealer'],
    ['dealerName', 'Dealer Name'],
    ['dateRange', 'Date / Scan Time Range'],
    ['scanType', 'Scan Type'],
    ['scanStatus', 'Scan Status'],
    ['userName', 'User Name'],
    ['syncStatus', 'Sync Status'],
    ['audit', 'Active Audit ID'],
    ['auditDate', 'Audit Date'],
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
    ['movementStatus', 'Movement Status'],
    ['partNumber', 'Part Number'],
    ['productCategory', 'Product Category'],
    ['model', 'Model'],
    ['year', 'Year'],
    ['action', 'Action'],
    ['varianceType', 'Variance Type'],
    ['status', 'Status'],
    ['scanModeOptions', 'Inventory Audit Options']
  ];
  const DATA_VERSION_KEY = 'dakshDataVersion';
  const BARCODE_LAST_BIN_KEY = 'dakshBarcodeLastBin';
  const SIDEBAR_WIDTH_KEY = 'dakshSidebarWidth';
  const SIDEBAR_MIN_WIDTH = 90;
  const SIDEBAR_MAX_WIDTH = 260;
  const SIDEBAR_WIDE_WIDTH = 132;
  const CURRENT_DATA_VERSION = '2026-06-21-invalid-scan-validation';
  if (storageGet(DATA_VERSION_KEY) !== CURRENT_DATA_VERSION) {
    bootLog('local data version refresh', {
      from: storageGet(DATA_VERSION_KEY) || '',
      to: CURRENT_DATA_VERSION
    });
    [SYNC_QUEUE_KEY, SYNC_LOG_KEY, CONNECTION_LOG_KEY, 'dakshReportPreviewCache'].forEach((key) => storageRemove(key));
    storageSet(DATA_VERSION_KEY, CURRENT_DATA_VERSION);
  }
  const AUDIT_PACK_REPORTS = [
    { key: 'bin-wise-stock', label: 'Bin Wise Stock Report' },
    { key: 'user-dealer-wise', label: 'User & Dealer Wise Report' },
    { key: 'raw-upi', label: 'Raw UPI Report' },
    { key: 'scan-register', label: 'Scan Register Report' },
    { key: 'invalid-scan-report', label: 'Invalid Scan Report' },
    { key: 'stock-summary', label: 'Stock Summary Report' },
    { key: 'product-group-summary', label: 'Product Group Summary' },
    { key: 'short', label: 'Short Report' },
    { key: 'excess', label: 'Excess Report' },
    { key: 'movement_wise_stock_analysis', label: 'Movement Wise Stock Analysis Report' },
    { key: 'damage', label: 'Damage Report' },
    { key: 'category-wise-variance-summary', label: 'Category Wise Variance Summary' },
    { key: 'partwise-inventory-audit', label: 'Part Inventory Audit Report' },
    { key: 'historical-audit-data', label: 'Historical Audit Data' },
    { key: 'parts-inventory-refresh-template', label: 'Part Inventory Refresh Template' },
    { key: 'local-parts', label: 'Local Parts Report' },
    { key: 'reconciliation-report', label: 'Reconciliation Report' },
    { key: 'dealer-reconciliation-report', label: 'Dealer Reconciliation Report' },
    { key: 'dead-stock-report', label: 'Dead Stock Report' },
    { key: 'fast-moving-report', label: 'Fast Moving Report' },
    { key: 'slow-moving-report', label: 'Slow Moving Report' },
    { key: 'critical-shortage-report', label: 'Critical Shortage Report' }
  ];
  const AUDIT_PACK_REPORT_KEYS = new Set(AUDIT_PACK_REPORTS.map((item) => item.key));
  function auditPackPermittedReportKeys() {
    if (normalizeUiRole(state.user?.role) === 'super_admin') return AUDIT_PACK_REPORT_KEYS;
    if (!state.effectiveAccessLoaded) return new Set();
    return new Set(AUDIT_PACK_REPORTS.filter(({ key }) => {
      const access = state.effectiveAccess[`report:${key}`];
      return access?.show === true && access?.view === true && access?.export === true;
    }).map(({ key }) => key));
  }
  const AUDIT_PACK_EXTRA_OPTIONS = [
    { key: 'includeDashboardSummary', label: 'Include Dashboard Summary' },
    { key: 'includeAuditInformation', label: 'Include Audit Information' },
    { key: 'includeDealerInformation', label: 'Include Dealer Information' },
    { key: 'includeScanStatistics', label: 'Include Scan Statistics' },
    { key: 'includePendingOfflineScanDetails', label: 'Include Pending/Offline Scan Details' },
    { key: 'includeUserWiseSummary', label: 'Include User Wise Summary' }
  ];
  const AUDIT_PACK_EXTRA_KEYS = new Set(AUDIT_PACK_EXTRA_OPTIONS.map((item) => item.key));
  const AUDIT_PACK_REPORT_GROUPS = [
    {
      title: 'Stock Reports',
      keys: ['stock-summary', 'product-group-summary', 'bin-wise-stock', 'partwise-inventory-audit', 'historical-audit-data', 'parts-inventory-refresh-template']
    },
    {
      title: 'Local Reports',
      keys: ['local-parts']
    },
    {
      title: 'Scan Reports',
      keys: ['scan-register', 'raw-upi', 'invalid-scan-report']
    },
    {
      title: 'Variance Reports',
      keys: ['category-wise-variance-summary', 'short', 'excess', 'damage']
    },
    {
      title: 'Analysis Reports',
      keys: ['movement_wise_stock_analysis', 'dead-stock-report', 'fast-moving-report', 'slow-moving-report', 'critical-shortage-report']
    },
    {
      title: 'Dealer & Reconciliation',
      keys: ['user-dealer-wise', 'reconciliation-report', 'dealer-reconciliation-report']
    }
  ];
  const AUDIT_PACK_STORAGE_KEY = 'dakshCompleteAuditPackSettingsV2';
  const REPORT_TITLES = {
    'historical-audit-data': 'Historical Audit Data',
    'new-part-identification': 'New Part Identification Report',
    'bin-wise-stock': 'Bin Wise Stock Report',
    'user-dealer-wise': 'User & Dealer Wise Report',
    'raw-upi': 'Raw UPI Report',
    'scan-register': 'Scan Register Report',
    'invalid-scan-report': 'Invalid Scan Report',
    'wrong-not-found-master': 'Invalid Scan Report',
    'multiple-bin-location-alert': 'Multiple Bin Location Alert Report',
    'stock-summary': 'Stock Summary Report',
    'product-group-summary': 'Product Group Summary',
    short: 'Short Report',
    excess: 'Excess Report',
    movement_wise_stock_analysis: 'Movement Wise Stock Analysis Report',
    damage: 'Damage Report',
    'category-wise-variance-summary': 'Category Wise Variance Summary',
    'partwise-inventory-audit': 'Part Inventory Audit Report',
    'parts-inventory-refresh-template': 'Part Inventory Refresh Template',
    'local-parts': 'Local Parts Report'
  };
  const CSV_REPORT_TYPES = new Set();
  const NO_PDF_EMAIL_REPORT_TYPES = new Set(['stock-summary', 'product-group-summary', 'parts-inventory-refresh-template']);
  const HEAVY_REPORT_TYPES = new Set([
    'multiple-bin-location-alert',
    'partwise-inventory-audit',
    'category-wise-variance-summary',
    'movement_wise_stock_analysis'
  ]);
  const REPORT_PREVIEW_TIMEOUT_MS = 45000;
  const REPORT_LAYOUT_KEYS = {
    'partwise-inventory-audit': 'part_inventory_audit_report_layout_v4',
    short: 'short_report_layout',
    excess: 'excess_report_layout',
    movement_wise_stock_analysis: 'movement_wise_stock_analysis_report_layout',
    damage: 'damage_report_layout',
    'bin-wise-stock': 'bin_wise_report_layout',
    'bin-stock': 'bin_wise_report_layout',
    'bin-wise': 'bin_wise_report_layout',
    'category-wise-variance-summary': 'category_variance_report_layout',
    'invalid-scan-report': 'invalid_scan_report_layout',
    'wrong-not-found-master': 'invalid_scan_report_layout',
    'multiple-bin-location-alert': 'multiple_bin_location_alert_report_layout'
  };
  const VIEW_TITLES = {
    dashboard: 'Dashboard',
    scan: 'Scan',
    reports: 'Reports',
    binTransfer: 'Bin Transfer',
    reconciliation: 'Reconciliation',
    master: 'Master Data',
    qr: 'QR / Barcode',
    devices: 'Device Control',
    syncCenter: 'Sync Report',
    archiveRestore: 'Archive & Restore Center',
    accessControl: 'User Control'
  };

  function ensureDeviceId() {
    if (!state.deviceId) {
      state.deviceId = `WEB-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      localStorage.setItem('dakshDeviceId', state.deviceId);
    }
    return state.deviceId;
  }

  function isMobileClient() {
    return /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
  }

  let scanAudioContext = null;
  function playTone(frequency, duration, delay = 0) {
    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) return;
      scanAudioContext = scanAudioContext || new AudioContext();
      const startAt = scanAudioContext.currentTime + delay;
      const oscillator = scanAudioContext.createOscillator();
      const gain = scanAudioContext.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(frequency, startAt);
      gain.gain.setValueAtTime(0.001, startAt);
      gain.gain.exponentialRampToValueAtTime(0.16, startAt + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, startAt + duration);
      oscillator.connect(gain);
      gain.connect(scanAudioContext.destination);
      oscillator.start(startAt);
      oscillator.stop(startAt + duration + 0.02);
    } catch (error) {}
  }

  function playScanTone(type = 'success') {
    if ($('#scan')?.classList.contains('active') && $('#barcodeEntry')?.classList.contains('active') && $('#barcodeBeep')?.checked === false) return;
    if (type === 'warning') {
      playTone(620, 0.12);
      return;
    }
    if (type === 'duplicate') {
      playTone(880, 0.08);
      playTone(880, 0.08, 0.14);
      return;
    }
    if (type === 'error') {
      playTone(220, 0.45);
      return;
    }
    playTone(1040, 0.1);
  }

  let smartBinPromptResolver = null;
  let smartBinPromptPayload = null;

  function escapeHtml(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function formatDealerDisplay(dealer = {}) {
    const code = cleanDealerCode(dealer.dealerCode || dealer.code || '');
    const name = String(dealer.dealerName || dealer.name || '').trim();
    if (code && name) return `${code} - ${name}`;
    return code || name || 'Dealer';
  }

  function normalizeLastSyncValue(...values) {
    for (const value of values) {
      const text = String(value || '').trim();
      if (!text || /^never$/i.test(text)) continue;
      const date = new Date(text);
      if (!Number.isNaN(date.getTime())) return date.toISOString();
    }
    return '';
  }

  function rememberLastSyncTime(...values) {
    const normalized = normalizeLastSyncValue(...values);
    if (normalized) storageSet(scopedStorageKey(LAST_SYNC_KEY), normalized);
    return normalized;
  }

  function selectedOptionText(select) {
    if (!select) return '';
    const option = select.options && select.options[select.selectedIndex];
    return option ? String(option.textContent || option.label || option.value || '').trim() : '';
  }

  function syncDealerSelectDisplay(select) {
    if (!select) return;
    select.title = selectedOptionText(select);
  }

  function applySidebarWidth(width, persist = false) {
    // This function is deprecated. Sidebar width is now fixed via CSS.
    return;
  }

  function initSidebarResize() {
    // This function is deprecated as the sidebar is now a fixed width.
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
      const url = new URL(href, window.location.origin);
      return url.origin !== window.location.origin;
    } catch (error) {
      return false;
    }
  }

  function enterpriseLink(value, href, options = {}) {
    const text = String(value === undefined || value === null || value === '' ? '-' : value);
    if (text === '-' || !href) return escapeHtml(text);
    const label = options.label || `Open ${text} in a new tab`;
    const classes = ['enterprise-link', options.className || ''].filter(Boolean).join(' ');
    const external = options.external ?? isExternalHref(href);
    return `<a class="${escapeHtml(classes)}" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" aria-label="${escapeHtml(label)}" data-external="${external ? 'true' : 'false'}">${escapeHtml(text)}</a>`;
  }

  function partActionButtonHtml(kind, part, options = {}) {
    const isCopy = kind === 'copy';
    const removeMode = String(options.removeMode || options.deleteMode || '').trim().toLowerCase();
    const disabled = !isCopy && !removeMode && !options.onRemove && !options.scanId && !options.partNumber;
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
      if (options.confirmText) attrs.push(`data-confirm-text="${escapeHtml(options.confirmText)}"`);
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
    if (!part) return escapeHtml(partNumber || '-');
    const extraClasses = String(className || '')
      .split(/\s+/)
      .map((cls) => cls.trim())
      .filter((cls) => cls && cls !== 'table-link');
    const classes = ['part-link-copy-group', 'part-link-static', ...extraClasses].join(' ');
    return `<span class="${escapeHtml(classes)}"><span class="part-number-selectable">${escapeHtml(part)}</span></span>`;
  }

  function deviceLink(deviceId, className = 'table-link') {
    const id = String(deviceId || '').trim();
    return id ? enterpriseLink(id, dashboardHref({ view: 'devices', deviceId: id }), { className, label: `Open device ${id} in a new tab` }) : escapeHtml(deviceId || '-');
  }

  function dashboardDeviceCell(deviceId) {
    const id = String(deviceId || '').trim();
    if (!id) return '<span class="device-id-cell">-</span>';
    return `<span class="device-id-cell" title="${escapeHtml(id)}">${deviceLink(id, 'table-link device-id-link')}</span>`;
  }

  function scannerLink(device = {}, className = 'table-link') {
    const name = String(device.deviceName || device.deviceId || '').trim();
    const id = String(device.deviceId || name).trim();
    return name ? enterpriseLink(name, dashboardHref({ view: 'devices', deviceId: id }), { className, label: `Open scanner ${name} in a new tab` }) : escapeHtml('-');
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

  const IST_TIME_ZONE = 'Asia/Kolkata';
  const IST_DATE_TIME_FORMAT = new Intl.DateTimeFormat('en-IN', {
    timeZone: IST_TIME_ZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  });
  const DISPLAY_IST_DATE_TIME_RE = /^\d{2}-[A-Za-z]{3}-\d{4}\s+\d{2}:\d{2}:\d{2}\s+(AM|PM)$/i;

  function istDateTimeParts(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return IST_DATE_TIME_FORMAT.formatToParts(date).reduce((acc, part) => {
      if (part.type !== 'literal') acc[part.type] = part.value;
      return acc;
    }, {});
  }

  function dateTime(value) {
    if (typeof value === 'string' && DISPLAY_IST_DATE_TIME_RE.test(value.trim())) {
      return value.trim().replace(/\s+(am|pm)$/i, (match) => match.toUpperCase());
    }
    const parts = istDateTimeParts(value);
    if (!parts) return value ? String(value) : '';
    return `${parts.day}-${parts.month}-${parts.year} ${parts.hour}:${parts.minute}:${parts.second} ${String(parts.dayPeriod || '').toUpperCase()}`;
  }

  function wholeNumber(value) {
    return Number(value || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 });
  }

  function stockQuantityText(value) {
    return Number(value || 0).toLocaleString('en-IN', { maximumFractionDigits: 12 });
  }

  function compactDateTime(value, separator = ' ') {
    const formatted = dateTime(value);
    return separator === ' ' ? formatted : formatted.replace(' ', separator);
  }

  function dashboardScanTime(value) {
    const formatted = dateTime(value);
    const match = formatted.match(/^(\d{2}-[A-Za-z]{3}-\d{4})\s+(\d{2}:\d{2}):\d{2}\s+(AM|PM)$/);
    return match ? `${match[1]}\n${match[2]} ${match[3]}` : formatted;
  }

  function money(value) {
    return Number(value || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }

  function money2(value) {
    return Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function percent2(value) {
    return `${(Number(value || 0) * 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
  }

  function toast(message, type = 'success') {
    const node = $('#toast');
    node.textContent = message;
    node.className = `toast active ${type}`;
    setTimeout(() => node.classList.remove('active'), 3600);
  }

  function showScanPopup(scan = {}) {
    const node = $('#scanPopup');
    if (!node) return;
    const partNumber = scan.partNumber || scan.part || '-';
    const dealer = scan.dealerName || scan.dealerCode || '-';
    node.innerHTML = `
      <strong>Part Scanned Successfully</strong>
      <dl>
        <div><dt>Part Number</dt><dd>${partLink(partNumber)}</dd></div>
        <div><dt>Part Description</dt><dd>${escapeHtml(scan.partDescription || scan.partName || '-')}</dd></div>
        <div><dt>Category</dt><dd>${escapeHtml(scan.category || '-')}</dd></div>
        <div><dt>Qty</dt><dd>${escapeHtml(scan.qty || scan.quantity || 0)}</dd></div>
        <div><dt>Bin</dt><dd>${escapeHtml(scan.binLocation || scan.bin || '-')}</dd></div>
        <div><dt>Dealer</dt><dd>${escapeHtml(dealer)}</dd></div>
        <div><dt>Time</dt><dd>${escapeHtml(dateTime(scan.timestamp || new Date()))}</dd></div>
      </dl>
    `;
    node.classList.add('active');
    clearTimeout(node.hideTimer);
    node.hideTimer = setTimeout(() => node.classList.remove('active'), 5200);
  }

  async function logout() {
    stopAuthSessionHeartbeat();
    try {
      await fetch(apiUrl('/api/auth/logout'), { method: 'POST', credentials: 'include' });
    } catch (_) {
      // Clear the browser copy even when the server is unreachable.
    } finally {
      clearSession();
      navigateTo('/', { replace: true });
    }
  }

  let authSessionHeartbeatTimer = null;
  let authSessionHeartbeatInFlight = false;
  let authSessionHeartbeatSeconds = 15;
  function stopAuthSessionHeartbeat() {
    if (authSessionHeartbeatTimer) clearInterval(authSessionHeartbeatTimer);
    authSessionHeartbeatTimer = null;
  }

  function startAuthSessionHeartbeat(intervalSeconds = authSessionHeartbeatSeconds) {
    stopAuthSessionHeartbeat();
    authSessionHeartbeatSeconds = Math.max(5, Math.min(60, Number(intervalSeconds) || 15));
    if (!state.token) return;
    authSessionHeartbeatTimer = setInterval(sendAuthSessionHeartbeat, authSessionHeartbeatSeconds * 1000);
    sendAuthSessionHeartbeat();
  }

  async function sendAuthSessionHeartbeat() {
    if (!state.token || authSessionHeartbeatInFlight) return;
    authSessionHeartbeatInFlight = true;
    try {
      const data = await api('/api/auth/heartbeat', { method: 'POST', body: {} });
      updateRotatedAuthToken(data.token);
      if (data.activityMonitoringEnabled === false) {
        stopAuthSessionHeartbeat();
      } else if (Number(data.heartbeatIntervalSeconds) !== authSessionHeartbeatSeconds) {
        startAuthSessionHeartbeat(data.heartbeatIntervalSeconds);
      }
    } catch (error) {
      if (error.status === 401) {
        stopAuthSessionHeartbeat();
        clearSession();
        navigateTo('/?sessionExpired=1', { replace: true });
      } else {
        console.warn('Session heartbeat failed; retrying on the next interval.', error.message);
      }
    } finally {
      authSessionHeartbeatInFlight = false;
    }
  }

  function clearSession() {
    bootLog('clearSession called');
    stopAuthSessionHeartbeat();
    const scopedActiveDealerKey = userScopedStorageKey(ACTIVE_DEALER_KEY);
    state.token = '';
    state.user = null;
    state.activeDealerId = '';
    state.assignedDealers = [];
    clearScopedLiveCaches({ clearReportCache: true });
    storageRemove('dakshToken');
    storageRemove('dakshUser');
    storageRemove(ACTIVE_DEALER_KEY);
    storageRemove(scopedActiveDealerKey);
    storageRemove('dakshAssignedDealers');
    try {
      if (window.sessionStorage) sessionStorage.clear();
    } catch (error) {
      bootWarn('sessionStorage clear failed', { error: errorDetails(error) });
    }
  }

  async function clearCacheAndReload() {
    if (window.DAKSH_RUNTIME && typeof window.DAKSH_RUNTIME.clearCacheAndReload === 'function') {
      await window.DAKSH_RUNTIME.clearCacheAndReload();
      return;
    }
    try {
      if (window.caches && typeof caches.keys === 'function') {
        const keys = await caches.keys().catch(() => []);
        await Promise.all(keys.map((key) => caches.delete(key).catch(() => false)));
      }
    } catch (error) {
      bootWarn('cache storage clear failed', { error: errorDetails(error) });
    }
    // A cache refresh must not remove the tab's login credentials. Explicit
    // logout owns session removal, including when runtime.js is unavailable.
    window.location.reload();
  }

  async function clearDashboardCacheAndReload() {
    const dealerCode = dashboardScopeDealerCode();
    const auditId = state.activeAudit && cleanDealerCode(state.activeAudit.dealerCode) === cleanDealerCode(dealerCode)
      ? String(state.activeAudit.auditId || '')
      : '';
    await api('/api/scans/cache/clear', { method: 'POST', body: { dealerCode, auditId } });
    invalidateDashboardScope();
    state.reportCache.clear();
    state.dashboardProductGroupCache.clear();
    await clearCacheAndReload();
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
      bootWarn('browser blocked navigation', {
        href,
        error: errorDetails(error)
      });
      const toastNode = $('#toast');
      if (toastNode) {
        toastNode.innerHTML = `Session expired. <a href="${escapeHtml(href)}">Open login</a>`;
        toastNode.className = 'toast active error';
      }
    }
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

  function isRetryableTransportError(error = {}) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
    const status = Number(error.status || 0);
    if ([408, 502, 503, 504].includes(status)) return true;
    if (status) return false;
    return /network|failed to fetch|load failed|timed?\s*out|timeout|offline|connection/i.test(String(error.message || ''));
  }

  function isAdminUser() {
    return state.user && ['admin', 'super_admin'].includes(normalizeUiRole(state.user.role));
  }

  function activeDealerId() {
    // Admins must use a dealer selected from the current server-loaded list.
    // Never fall back to a stale localStorage dealer ID during application boot.
    if (isAdminUser()) return cleanDealerCode(state.dashboardDealerCode || $('#dashboardDealerSelect')?.value || '');
    return cleanDealerCode(state.activeDealerId || storageGet(userScopedStorageKey(ACTIVE_DEALER_KEY)) || storageGet(ACTIVE_DEALER_KEY) || '');
  }

  function dealerByCode(dealerCode) {
    const code = cleanDealerCode(dealerCode || '');
    return (state.dealers || state.assignedDealers || []).find((dealer) => cleanDealerCode(dealer.dealerCode || dealer.code || dealer.id || '') === code) ||
      (state.assignedDealers || []).find((dealer) => cleanDealerCode(dealer.dealerCode || dealer.code || dealer.id || '') === code) ||
      null;
  }

  function activeDealer() {
    return dealerByCode(activeDealerId());
  }

  function shouldAttachDealerScope(path) {
    if (!state.token) return false;
    const dealerCode = activeDealerId();
    if (!dealerCode) return false;
    const url = new URL(String(path || ''), window.location.origin);
    // These admin screens explicitly select their target dealer. Adding the
    // dashboard dealer here creates a false conflict when a Super Admin works
    // on a different dealer from the one shown in the top bar.
    if (/^\/api\/admin-delete(?:\/|$)/.test(url.pathname)
      || /^\/api\/master\/dealers(?:\/|$)/.test(url.pathname)) return false;
    if (!url.pathname.startsWith('/api/')) return false;
    return !/^\/api\/auth\//.test(url.pathname) && url.pathname !== '/api/health';
  }

  function withActiveDealerQuery(path, body = null) {
    if (!shouldAttachDealerScope(path)) return path;
    const dealerCode = activeDealerId();
    const isAbsolute = /^https?:\/\//i.test(String(path || ''));
    const url = new URL(String(path || ''), window.location.origin);
    const bodyScope = body instanceof FormData ? body.get('dealerCode') : body?.dealerCode || body?.filters?.dealerCode;
    const intendedDealer = url.searchParams.get('activeDealerId') || url.searchParams.get('dealerId') || url.searchParams.get('dealerCode') || url.searchParams.get('dealer') || bodyScope || dealerCode;
    if (!url.searchParams.get('activeDealerId')) url.searchParams.set('activeDealerId', intendedDealer);
    if (!url.searchParams.get('dealerCode')) url.searchParams.set('dealerCode', intendedDealer);
    return isAbsolute ? url.href : `${url.pathname}${url.search}${url.hash}`;
  }

  function withActiveDealerBody(body, path = '') {
    // Authentication requests must not inherit another user's dealer. Any
    // dealer explicitly supplied by the caller remains in the original body.
    if (/^\/api\/auth(?:\/|\?|$)/.test(path)) return body;
    if (/^\/api\/admin-delete(?:\/|\?|$)/.test(path)
      || /^\/api\/master\/dealers(?:\/|\?|$)/.test(path)) return body;
    if (!body) return body;
    const dealerCode = activeDealerId();
    if (!dealerCode) return body;
    if (body instanceof FormData) {
      if (!body.has('activeDealerId')) body.append('activeDealerId', body.get('dealerCode') || dealerCode);
      if (!body.has('dealerCode') || cleanDealerCode(body.get('dealerCode')) === 'ALL') body.set('dealerCode', dealerCode);
      return body;
    }
    if (typeof body !== 'object' || Array.isArray(body)) return body;
    const next = { ...body, activeDealerId: body.activeDealerId || body.dealerCode || body.filters?.dealerCode || dealerCode };
    const bodyDealer = cleanDealerCode(next.dealerCode || '');
    if (!bodyDealer) next.dealerCode = next.activeDealerId;
    return next;
  }

  let dealerContextVersion = 0;
  const pendingStatusRequests = new Map();

  function api(path, options = {}) {
    const request = apiInternal(path, options);
    return window.DAKSH_NAV ? window.DAKSH_NAV.trackRequest(path, options, request) : request;
  }

  function apiInternal(path, options = {}) {
    const statusRead = (options.method || 'GET').toUpperCase() === 'GET'
      && /^\/api\/(?:health|devices|scans\/history|sync\/status)(?:\?|$)/.test(path);
    // Include dealer scope and credentials; never share independently cancelled reads.
    if (!statusRead || options.signal) return apiRequest(path, options);
    const key = `${state.token || ''}:${apiUrl(withActiveDealerQuery(path))}`;
    if (pendingStatusRequests.has(key)) return pendingStatusRequests.get(key);
    const request = apiRequest(path, options).finally(() => pendingStatusRequests.delete(key));
    pendingStatusRequests.set(key, request);
    return request;
  }

  async function apiRequest(path, options = {}) {
    const contextVersion = dealerContextVersion;
    const contextDealer = activeDealerId();
    if (state.dealerSwitching && /^(?:POST|PUT|PATCH|DELETE)$/i.test(options.method || 'GET')
      && /^\/api\/(?:scans|scan|inventory|local-parts|mobile|sync)(?:\/|$)/.test(path)) {
      const error = new Error('Dealer selection is loading. Retry after it is confirmed.');
      error.status = 409;
      throw error;
    }
    const requestMethod = (options.method || 'GET').toUpperCase();
    const statusRead = requestMethod === 'GET'
      && /^\/api\/(?:health|devices|scans\/history|sync\/status)(?:\?|$)/.test(path);
    const dashboardRead = requestMethod === 'GET'
      && /^\/api\/scans\/(?:dashboard(?:\/product-group-summary(?:\/details)?)?|live|recent)(?:\?|$)/.test(path);
    const binValidationRequest = /^\/api\/scans\/(?:validate-bin|resolve-bin)(?:\?|$)/.test(path);
    // Every read must settle so a stalled endpoint cannot leave a view loading forever.
    // Explicit per-request timeouts still override these safe defaults.
    const defaultReadTimeout = requestMethod === 'GET' ? 20000 : 0;
    const { timeoutMs = dashboardRead ? 30000 : statusRead ? 15000 : binValidationRequest ? 8000 : defaultReadTimeout, ...fetchOptions } = options;
    const headers = fetchOptions.headers ? { ...fetchOptions.headers } : {};
    const requestBody = fetchOptions.body ? withActiveDealerBody(fetchOptions.body, path) : fetchOptions.body;
    const requestPath = apiUrl(withActiveDealerQuery(path, requestBody));
    const isFormData = requestBody instanceof FormData;
    if (!isFormData) headers['Content-Type'] = 'application/json';
    if (state.token) headers.Authorization = `Bearer ${state.token}`;

    const isMobileSyncRequest = /^\/api\/mobile\/|^\/api\/sync\//.test(path);
    let timeout = null;
    let timeoutTriggered = false;
    let externalAbortHandler = null;
    const externalSignal = fetchOptions.signal;
    if (Number(timeoutMs) > 0 && typeof AbortController !== 'undefined') {
      const controller = new AbortController();
      fetchOptions.signal = controller.signal;
      if (externalSignal) {
        externalAbortHandler = () => controller.abort(externalSignal.reason || 'cancelled');
        if (externalSignal.aborted) externalAbortHandler();
        else externalSignal.addEventListener('abort', externalAbortHandler, { once: true });
      }
      timeout = setTimeout(() => {
        timeoutTriggered = true;
        controller.abort('timeout');
      }, Number(timeoutMs));
    }
    let response;
    try {
      response = await fetch(requestPath, {
        ...fetchOptions,
        cache: fetchOptions.cache || 'no-store',
        headers,
        body: isFormData ? requestBody : requestBody ? JSON.stringify(requestBody) : undefined
      });
      const data = await parseApiResponse(response);
      const savedDealer = response.headers?.get('X-Dealer-Code');
      if (savedDealer) {
        const expectedDealer = new URL(requestPath, window.location.origin).searchParams.get('dealerCode');
        if (expectedDealer && cleanDealerCode(savedDealer) !== cleanDealerCode(expectedDealer)) {
          const error = new Error('Server response belongs to a different dealer. Refresh the selected dealer.');
          error.status = 409;
          error.code = 'DEALER_RESPONSE_MISMATCH';
          throw error;
        }
      }
      if (shouldAttachDealerScope(path) && (contextVersion !== dealerContextVersion || contextDealer !== activeDealerId())) {
        const error = new Error('Dealer changed while the request was running. Refresh the selected dealer.');
        error.status = 409;
        error.code = 'STALE_DEALER_RESPONSE';
        throw error;
      }
      if (data && data.invalidJson) {
        const error = new Error(data.message);
        error.status = response.status;
        error.data = data;
        throw error;
      }
      if (!response.ok) {
        // Authentication failures must never invoke explicit logout or erase
        // entered data. The server still rejects unauthenticated requests.
        const error = new Error(apiErrorMessage(data, response.statusText));
        error.status = response.status;
        error.data = data;
        throw error;
      }
      if (isMobileSyncRequest) {
        if (data && data.success === false) {
          const error = new Error(data.message || 'Mobile sync failed');
          error.status = response.status;
          error.data = data;
          throw error;
        }
      }
      return data;
    } catch (error) {
      if (timeoutTriggered && binValidationRequest) throw new Error('Bin validation timed out. Please retry or check your connection.');
      if (timeoutTriggered) throw new Error(dashboardRead
        ? `Server response delayed — retry. (${path})`
        : 'Server response delayed — retry.');
      throw error;
    } finally {
      if (timeout) clearTimeout(timeout);
      if (externalSignal && externalAbortHandler) externalSignal.removeEventListener('abort', externalAbortHandler);
    }
  }

  function sanitizeDownloadFileName(value, fallback = 'download.bin') {
    const text = String(value || '').trim().replace(/^["']|["']$/g, '');
    if (!text) return fallback;
    return text.replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim() || fallback;
  }

  function filenameFromContentDisposition(header = '') {
    const text = String(header || '').trim();
    if (!text) return '';
    const utf8Match = text.match(/filename\*\s*=\s*([^']*)''([^;]+)/i);
    if (utf8Match) {
      try {
        return sanitizeDownloadFileName(decodeURIComponent(utf8Match[2].trim().replace(/^"|"$/g, '')));
      } catch (error) {
        return sanitizeDownloadFileName(utf8Match[2]);
      }
    }
    const quotedMatch = text.match(/filename\s*=\s*"([^"]+)"/i);
    if (quotedMatch) return sanitizeDownloadFileName(quotedMatch[1]);
    const plainMatch = text.match(/filename\s*=\s*([^;]+)/i);
    if (plainMatch) return sanitizeDownloadFileName(plainMatch[1]);
    return '';
  }

  function downloadFileNameFromPath(path, fallback = 'download.bin') {
    try {
      const url = new URL(String(path || ''), window.location.origin);
      const lastSegment = decodeURIComponent((url.pathname.split('/').filter(Boolean).pop() || '').trim());
      return sanitizeDownloadFileName(lastSegment || fallback, fallback);
    } catch (error) {
      return fallback;
    }
  }

  function resolveDownloadFileName(response, path, requestedName) {
    const fromHeader = filenameFromContentDisposition(response.headers.get('content-disposition'));
    return sanitizeDownloadFileName(fromHeader || requestedName || downloadFileNameFromPath(path), 'download.bin');
  }

  async function downloadGet(path, fileName, options = {}) {
    const { headers: optionHeaders, timeoutMs = 120000, ...fetchOptions } = options || {};
    const controller = new AbortController();
    const externalSignal = fetchOptions.signal;
    const abort = () => controller.abort(externalSignal.reason);
    if (externalSignal?.aborted) abort();
    else externalSignal?.addEventListener('abort', abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await fetch(apiUrl(withActiveDealerQuery(path)), {
        ...fetchOptions,
        signal: controller.signal,
        cache: fetchOptions.cache || 'no-store',
        headers: {
          ...(optionHeaders || {}),
          ...(state.token ? { Authorization: `Bearer ${state.token}` } : {})
        }
      });
      if (!response.ok) throw new Error(apiErrorMessage(await parseApiResponse(response), response.statusText));
      const blob = await response.blob();
      const finalName = resolveDownloadFileName(response, path, fileName);
      triggerDownload(blob, finalName);
      return finalName;
    } catch (error) {
      if (timedOut) throw new Error('Report download timed out. Please retry.');
      throw error;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', abort);
    }
  }

  async function downloadPost(path, body, fileName, options = {}) {
    const { headers: optionHeaders, timeoutMs = 0, ...fetchOptions } = options || {};
    const externalSignal = fetchOptions.signal;
    const controller = Number(timeoutMs) > 0 ? new AbortController() : null;
    const abort = () => controller?.abort(externalSignal.reason);
    let timedOut = false;
    let timer = null;
    if (controller) {
      fetchOptions.signal = controller.signal;
      if (externalSignal?.aborted) abort();
      else externalSignal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }
    try {
      const response = await fetch(apiUrl(withActiveDealerQuery(path)), {
        ...fetchOptions,
        method: 'POST',
        cache: fetchOptions.cache || 'no-store',
        headers: {
          ...(optionHeaders || {}),
          'Content-Type': 'application/json',
          ...(state.token ? { Authorization: `Bearer ${state.token}` } : {})
        },
        body: JSON.stringify(withActiveDealerBody(body))
      });
      if (!response.ok) throw new Error(apiErrorMessage(await parseApiResponse(response), response.statusText));
      const blob = await response.blob();
      const finalName = resolveDownloadFileName(response, path, fileName);
      triggerDownload(blob, finalName);
      return finalName;
    } catch (error) {
      if (timedOut) throw new Error('Report download timed out. Please retry.');
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (controller) externalSignal?.removeEventListener('abort', abort);
    }
  }

  function triggerDownload(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = sanitizeDownloadFileName(fileName, 'download.bin');
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Browsers consume the blob URL asynchronously after the click. Revoking it
    // synchronously can cancel the save, especially for large workbooks.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  function formObject(form) {
    const formData = new FormData(form);
    const data = Object.fromEntries(formData.entries());
    const dealerAccessValues = formData.getAll('dealerAccess')
      .flatMap((value) => Array.isArray(value) ? value : String(value || '').split(/[,;\n]+/))
      .map(cleanDealerCode)
      .filter(Boolean);
    if (dealerAccessValues.length) data.dealerAccess = dealerAccessValues;
    if (data.dealerCode) data.dealerCode = cleanDealerCode(data.dealerCode);
    return data;
  }

  function cleanDealerCode(value) {
    const text = String(value || '').trim();
    if (text.toLowerCase() === 'all') return 'ALL';
    const match = text.match(/\(([^()]+)\)\s*$/);
    if (match) return match[1].trim().toUpperCase();
    const dashMatch = text.match(/^([A-Za-z0-9_]{3,})\s+-\s+.+$/);
    return (dashMatch ? dashMatch[1] : text).trim().toUpperCase();
  }

  function cleanDealerAccessInput(value) {
    const rawItems = Array.isArray(value) ? value : String(value || '').split(/[,;\n]+/);
    return Array.from(new Set(rawItems
      .map(cleanDealerCode)
      .filter(Boolean)));
  }

  function isTestDealer(dealer = {}) {
    return /^SYNC/i.test(dealer.dealerCode || '') || /sync test/i.test(dealer.dealerName || '');
  }

  function queryFromForm(form, omit = []) {
    const params = new URLSearchParams();
    Object.entries(formObject(form)).forEach(([key, value]) => {
      if (omit.includes(key)) return;
      if (String(value || '').trim()) params.set(key, String(value).trim());
    });
    return params.toString();
  }

  function setText(id, value) {
    const node = $(`#${id}`);
    if (node) node.textContent = value;
  }

  function setLivePill(id, text, ok) {
    const node = $(`#${id}`);
    if (!node) return;
    node.textContent = text;
    node.classList.remove('green-dot', 'red-dot', 'orange-dot', 'blue-dot', 'yellow-dot');
    node.classList.add(ok ? 'green-dot' : 'red-dot');
  }

  function setStatusPill(id, text, status = 'green') {
    const node = $(`#${id}`);
    if (!node) return;
    node.textContent = text;
    node.classList.remove('green-dot', 'red-dot', 'orange-dot', 'blue-dot', 'yellow-dot');
    node.classList.add(`${status}-dot`);
  }

  function setDbHealthPill(id, connected, statusText) {
    const normalized = String(statusText || '').trim().toLowerCase();
    const known = Boolean(normalized && normalized !== 'not checked');
    const ok = connected === true || normalized === 'connected' || normalized === 'online';
    const label = ok ? 'Connected' : known ? (statusText || 'Offline') : 'Not checked';
    setStatusPill(id, label, ok ? 'green' : known ? 'red' : 'orange');
  }

  function normalizeUiRole(role) {
    const normalized = String(role || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    return ['staff', 'scanner', 'supervisor', 'outward_counter'].includes(normalized) ? 'audit_user' : normalized;
  }

  function roleDisplayName(role) {
    const normalized = normalizeUiRole(role);
    if (normalized === 'super_admin') return 'Super Admin';
    if (normalized === 'admin') return 'Administrator';
    if (normalized === 'mobile_user') return 'Mobile User';
    if (['audit_user', 'staff', 'scanner', 'supervisor', 'outward_counter'].includes(normalized)) return 'Audit User';
    return role ? String(role).replace(/^./, (char) => char.toUpperCase()) : 'User';
  }

  function userLoginName() {
    return state.user ? state.user.username || state.user.email || state.user.id || state.user.name || 'user' : 'user';
  }

  function setUserMenuOpen(open) {
    const menu = $('#userMenu');
    const button = $('#userMenuButton');
    const dropdown = $('#userDropdown');
    if (!menu || !button || !dropdown) return;
    menu.classList.toggle('open', Boolean(open));
    button.setAttribute('aria-expanded', open ? 'true' : 'false');
    dropdown.hidden = !open;
  }

  function deviceStatusText(count) {
    const value = Number(count || 0);
    return `Devices: ${value} ${value > 0 ? 'Online' : 'Connected'}`;
  }

  function setHeaderDeviceStatus(count) {
    const value = Number(count || 0);
    setLivePill('topDeviceStatus', deviceStatusText(value), value > 0);
  }

  function normalizeSyncDetail(detail) {
    const text = String(detail || 'Synced').trim();
    if (/fail|offline|error/i.test(text)) return 'Failed';
    if (/pending/i.test(text)) return 'Pending';
    if (/syncing|working/i.test(text)) return 'Syncing';
    return 'Synced';
  }

  function setHeaderSyncStatus(detail = 'Synced', ok = true) {
    const label = normalizeSyncDetail(detail);
    setLivePill('topSyncStatus', `Sync: Auto ON / ${label}`, ok);
  }

  function setDashboardSyncStatus(detail = 'Synced', ok = true) {
    const label = normalizeSyncDetail(detail);
    setLivePill('homeSyncBadge', `Sync: Auto ON / ${label}`, ok);
  }

  function updateScannerStatusBar(status = {}) {
    const counts = syncCounts();
    const connectedDevices = Number(status.connectedDevices ?? status.activeCount ?? state.activeDeviceCount ?? 0);
    const activeScanners = Number(status.activeScannerCount ?? connectedDevices);
    const offlineDevices = Number(status.offlineDevices ?? 0);
    const pendingSyncCount = Number(status.pendingSyncCount ?? counts.total ?? 0);
    const lastActivityAt = status.lastActivityAt || status.at || state.lastRealtimeAt;
    state.activeDeviceCount = connectedDevices;
    setStatusPill('topServerStatus', 'Server: Connected', 'green');
    setHeaderDeviceStatus(connectedDevices);
    setStatusPill('topScannerStatus', `Scanners: ${activeScanners} Active`, activeScanners ? 'green' : 'red');
    setStatusPill('topPendingStatus', `Pending: ${pendingSyncCount}`, pendingSyncCount ? 'orange' : 'green');
    setStatusPill('topOfflineStatus', `Offline: ${offlineDevices}`, offlineDevices ? 'orange' : 'green');
    setStatusPill('topRealtimeStatus', lastActivityAt ? 'Realtime: Live' : 'Realtime: Waiting', lastActivityAt ? 'blue' : 'red');
    setDashboardKpiValue('dashConnectedScanners', wholeNumber(activeScanners));
    setDashboardKpiValue('dashOfflineDevices', wholeNumber(offlineDevices));
    setDashboardKpiValue('auditConnectedScanners', wholeNumber(activeScanners));
    setDashboardKpiValue('auditOfflineDevices', wholeNumber(offlineDevices));
    updateDashboardHealth({ ...state.lastSyncStatus, connectedDevices: activeScanners, offlineDevices, pending: pendingSyncCount });
    setDashboardKpiValue('dashRealtimeActivity', lastActivityAt ? compactDateTime(lastActivityAt) : 'Waiting', { time: true });
  }

  function kpiValueSize(text, options = {}) {
    if (options.time) return 16;
    const plain = String(text || '').trim();
    if (!plain || plain === '-' || plain === 'Never') return 20;
    const parts = plain.split(/\s+/).filter(Boolean);
    const longest = parts.reduce((max, part) => Math.max(max, part.length), 0);
    const total = plain.replace(/\s+/g, '').length;
    if (longest > 14 || total > 18) return 18;
    if (longest > 11 || total > 14) return 18;
    if (longest > 10 || total >= 12) return 18;
    if (longest > 9) return 20;
    if (longest > 7 || total > 10) return 22;
    return 24;
  }

  function setDashboardKpiValue(id, value, options = {}) {
    const node = $(`#${id}`);
    if (!node) return;
    const text = String(value === undefined || value === null || value === '' ? '-' : value);
    node.textContent = text.replace(/\n/g, ' ');
    node.title = text;
  }

  function hasConnectionStatus(status = {}) {
    return Boolean(
      status.server ||
      status.serverStatus ||
      status.db ||
      status.databaseStatus ||
      status.postgresStatus ||
      status.activeDatabase ||
      status.serverUrl ||
      status.ip
    );
  }

  function isLocalhostUrl(value) {
    const text = String(value || '').trim().toLowerCase();
    if (!text) return false;
    try {
      const url = new URL(text);
      return ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
    } catch (error) {
      return /localhost|127\.0\.0\.1|\[::1\]/.test(text);
    }
  }

  function currentDealerCode() {
    const activeDealer = activeDealerId();
    if (activeDealer) return activeDealer;
    const selected = $$('.dealerSelect')
      .map((select) => cleanDealerCode(select.value || ''))
      .find((value) => value && value !== 'ALL');
    if (selected) return selected;
    if (state.activeAudit && state.activeAudit.dealerCode) return cleanDealerCode(state.activeAudit.dealerCode);
    return '';
  }

  function setDealerSelectValue(select, dealerCode, fallback = '') {
    if (!select) return;
    const value = cleanDealerCode(dealerCode || '');
    const fallbackValue = fallback === 'all' ? 'all' : cleanDealerCode(fallback || '');
    const options = Array.from(select.options || []);
    if (value && options.some((option) => cleanDealerCode(option.value) === value)) {
      select.value = options.find((option) => cleanDealerCode(option.value) === value).value;
    } else if (fallbackValue && options.some((option) => cleanDealerCode(option.value) === fallbackValue)) {
      select.value = options.find((option) => cleanDealerCode(option.value) === fallbackValue).value;
    } else if (options.some((option) => option.value === '')) {
      select.value = '';
    }
  }

  function selectedScanDealerCode() {
    const activeScanSelect = $('#scan .subview.active select[name="dealerCode"]');
    const historySelect = $('#scanHistoryDealer');
    const dealerCode = cleanDealerCode((activeScanSelect && activeScanSelect.value) || (historySelect && historySelect.value) || '');
    return dealerCode === 'ALL' ? '' : dealerCode;
  }

  function selectedDashboardDealerCode() {
    // The audit-specific selector can exist but remain empty while the main
    // dashboard dealer selector already has the active dealer selected.
    const auditDealer = cleanDealerCode($('#dashboardAuditDealerSelect')?.value || '');
    const dashboardDealer = cleanDealerCode($('#dashboardDealerSelect')?.value || '');
    const dealerCode = auditDealer && auditDealer !== 'ALL'
      ? auditDealer
      : dashboardDealer || cleanDealerCode(state.dashboardDealerCode || activeDealerId() || state.activeAudit?.dealerCode || '');
    return dealerCode === 'ALL' ? '' : dealerCode;
  }

  function dashboardScopeDealerCode() {
    return selectedDashboardDealerCode() || (state.activeAudit && state.activeAudit.dealerCode ? cleanDealerCode(state.activeAudit.dealerCode) : '');
  }

  function applyActiveAuditToPayload(payload = {}) {
    const selectedDealer = activeDealerId();
    if (selectedDealer) {
      const dealer = activeDealer() || {};
      const selectedAuditId = activeAuditIdForDealer(selectedDealer);
      return {
        ...payload,
        dealerCode: selectedDealer,
        activeDealerId: selectedDealer,
        dealerName: dealer.dealerName || dealer.name || payload.dealerName || '',
        auditId: selectedAuditId,
        syncKey: ''
      };
    }
    if (!state.activeAudit || !state.activeAudit.dealerCode) return payload;
    return {
      ...payload,
      dealerCode: cleanDealerCode(state.activeAudit.dealerCode),
      dealerName: state.activeAudit.dealerName || '',
      auditId: state.activeAudit.auditId || '',
      syncKey: ''
    };
  }

  function appendActiveAuditQuery(params = new URLSearchParams()) {
    const selectedDealer = activeDealerId();
    if (selectedDealer) {
      params.set('dealerCode', selectedDealer);
      params.set('activeDealerId', selectedDealer);
      const auditId = activeAuditIdForDealer(selectedDealer);
      if (auditId) params.set('auditId', auditId);
      return params;
    }
    if (state.activeAudit && state.activeAudit.dealerCode) {
      params.set('dealerCode', cleanDealerCode(state.activeAudit.dealerCode));
      if (state.activeAudit.auditId) params.set('auditId', String(state.activeAudit.auditId).trim());
    }
    return params;
  }

  function appendDashboardScopeQuery(params = new URLSearchParams()) {
    const dealerCode = selectedDashboardDealerCode() || cleanDealerCode(state.activeAudit?.dealerCode || '');
    if (dealerCode && dealerCode !== 'ALL') {
      params.set('dealerCode', dealerCode);
      params.set('activeDealerId', dealerCode);
      const auditId = state.activeAudit && cleanDealerCode(state.activeAudit.dealerCode) === dealerCode
        ? String(state.activeAudit.auditId || '').trim()
        : '';
      if (auditId) params.set('auditId', auditId);
      return params;
    }
    // Do not send a fabricated dealer code: callers can show a selection prompt.
    params.delete('dealerCode');
    params.delete('activeDealerId');
    params.delete('auditId');
    return params;
  }

  function selectedDashboardRange() {
    const value = String($('#dashboardDateRange')?.value || 'audit').trim().toLowerCase();
    return ['today', '7d', '30d', 'audit'].includes(value) ? value : 'audit';
  }

  function updateDashboardScopeSummary() {
    const dealerCode = dashboardScopeDealerCode();
    const dealer = dealerByCode(dealerCode) || {};
    const dealerName = String(dealer.dealerName || dealer.name || state.activeAudit?.dealerName || '').trim();
    const header = dealerCode ? `${dealerCode}${dealerName ? ` - ${dealerName}` : ''}` : 'Select a dealer';
    const audit = state.activeAudit && cleanDealerCode(state.activeAudit.dealerCode) === cleanDealerCode(dealerCode)
      ? state.activeAudit
      : null;
    setText('dashboardScopeSummary', `${header}${audit ? ` · Audit ${audit.auditId} · ${audit.auditStatus || 'ACTIVE'}` : dealerCode ? ' · No active audit' : ''}`);
  }

  function setDashboardRefreshState(refreshing) {
    const button = $('#dashboardRefreshButton');
    if (button) {
      button.disabled = Boolean(refreshing);
      button.classList.toggle('is-refreshing', Boolean(refreshing));
    }
    setText('dashboardRefreshLabel', refreshing ? 'Refreshing' : 'Refresh');
  }

  function dashboardQueryString(options = {}) {
    const params = appendDashboardScopeQuery(new URLSearchParams());
    params.set('range', selectedDashboardRange());
    if (options.forceRefresh === true) {
      params.set('refresh', 'true');
      params.set('_', String(Date.now()));
    }
    return params.toString();
  }

  function dashboardViewScopeBaseKey() {
    const user = state.user || {};
    const permissionContext = {
      userId: String(user.id || user._id || user.username || ''),
      role: normalizeUiRole(user.role),
      assignedDealers: (state.assignedDealers || []).map((dealer) => cleanDealerCode(dealer.dealerCode || dealer.code || dealer.id || dealer)).sort(),
      effectiveAccess: state.effectiveAccess || {}
    };
    return JSON.stringify({
      permissionContext,
      dealerCode: dashboardScopeDealerCode(),
      range: selectedDashboardRange()
    });
  }

  function dashboardViewScopeKey() {
    const dealerCode = dashboardScopeDealerCode();
    const auditId = state.activeAudit && cleanDealerCode(state.activeAudit.dealerCode) === cleanDealerCode(dealerCode)
      ? String(state.activeAudit.auditId || state.activeAudit._id || '')
      : '';
    return `${dashboardViewScopeBaseKey()}|${auditId}`;
  }

  function updateDashboardRefreshMeta(errorMessage = '') {
    const last = Number(state.dashboardLastLoadedAt || 0);
    const formatted = last
      ? new Date(last).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '—';
    setText('dashboardLastRefreshed', `Last refreshed: ${formatted}`);
    setText('dashboardRefreshMessage', errorMessage || '');
  }

  function activeAuditMatchesScan(scan = {}) {
    const dashboardDealer = dashboardScopeDealerCode();
    if (!dashboardDealer) return true;
    const scanDealer = cleanDealerCode(scan.dealerCode || scan.dealer || '');
    return !scanDealer || scanDealer === dashboardDealer;
  }

  function filterActiveAuditScans(scans = []) {
    return Array.isArray(scans) ? scans.filter(activeAuditMatchesScan) : [];
  }

  function dashboardStatsMatchesActiveAudit(stats = {}) {
    const dashboardDealer = dashboardScopeDealerCode();
    const selectedRange = selectedDashboardRange();
    const statsRange = String(stats.dashboardRange || '').trim().toLowerCase();
    if (selectedRange !== 'audit' && statsRange !== selectedRange) return false;
    if (!dashboardDealer) return true;
    const dealerCode = cleanDealerCode(stats.dealerCode || stats.activeDealerCode || '');
    if (!dealerCode) return false;
    return dealerCode === dashboardDealer;
  }

  function dashboardPayloadMatchesActiveAudit(payload = {}) {
    const dashboardDealer = dashboardScopeDealerCode();
    if (!dashboardDealer) return true;
    const payloadDealer = cleanDealerCode(
      payload.dealerCode ||
      payload.activeDealerCode ||
      (payload.stats && payload.stats.dealerCode) ||
      (payload.activeAudit && payload.activeAudit.dealerCode) ||
      ''
    );
    if (payloadDealer) {
      return payloadDealer === dashboardDealer;
    }
    const scans = Array.isArray(payload.recent) ? payload.recent : (Array.isArray(payload.scans) ? payload.scans : []);
    return scans.some((scan) => cleanDealerCode(scan.dealerCode || scan.dealer || '') === dashboardDealer);
  }

  function availableActiveDealers() {
    const source = (isAdminUser()
      ? (state.dealersLoadedAt || state.dealers?.length ? state.dealers : state.assignedDealers)
      : (state.assignedDealers && state.assignedDealers.length ? state.assignedDealers : state.dealers)) || [];
    return source.filter((dealer) => !isTestDealer(dealer));
  }

  function setActiveDealerId(dealerCode, options = {}) {
    const code = cleanDealerCode(dealerCode || '');
    if (code !== activeDealerId()) {
      dealerContextVersion += 1;
      clearScopedLiveCaches({ clearReportCache: true });
      pendingStatusRequests.clear();
      const rows = $('#scanHistoryRows');
      if (rows) rows.innerHTML = '<tr><td colspan="18">Loading selected dealer...</td></tr>';
      const stream = $('#streamRows');
      if (stream) stream.innerHTML = '';
    }
    state.activeDealerId = code;
    if (isAdminUser()) state.dashboardDealerCode = code;
    const scopedActiveDealerKey = userScopedStorageKey(ACTIVE_DEALER_KEY);
    if (code) {
      storageSet(ACTIVE_DEALER_KEY, code);
      storageSet(scopedActiveDealerKey, code);
    } else {
      storageRemove(ACTIVE_DEALER_KEY);
      storageRemove(scopedActiveDealerKey);
    }
    if (options.persistAssigned !== false && state.assignedDealers) {
      storageSet('dakshAssignedDealers', JSON.stringify(state.assignedDealers));
    }
    $$('.dealerSelect').forEach((select) => {
      if (code && Array.from(select.options || []).some((option) => cleanDealerCode(option.value) === code)) {
        setDealerSelectValue(select, code);
        syncDealerSelectDisplay(select);
      }
    });
    renderSyncQueue();
    renderSyncLog();
    updateSyncBadges();
    updateActiveAuditUi();
  }

  function clearScopedLiveCaches({ clearReportCache = false } = {}) {
    state.dashboardAbortController?.abort();
    state.reportAbortController?.abort();
    state.scanHistoryLoadRequestId = null;
    state.barcodeServerDuplicateChecks.clear();
    state.barcodeScanLocks.clear();
    state.barcodeDuplicateLocks.clear();
    state.recentRealtimeScanIds.clear();
    state.scanHistoryRecords = [];
    state.scanStreamRecords = [];
    state.dashboardStats = null;
    state.dashboardLoaded = false;
    state.dashboardLoadedScopeKey = '';
    state.dashboardLoadScopeKey = '';
    state.dashboardLastLoadedAt = 0;
    state.dashboardLoadPromise = null;
    state.dashboardAbortController = null;
    state.dashboardProductGroupCache.clear();
    state.dashboardProductGroupRows = [];
    state.dashboardProductGroupLoadedAt = 0;
    state.dashboardProductGroupScopeKey = '';
    if (clearReportCache) state.reportCache.clear();
  }

  function ensureActiveDealerSelection() {
    const dealers = availableActiveDealers();
    const current = activeDealerId();
    if (current && dealers.some((dealer) => cleanDealerCode(dealer.dealerCode || dealer.code || dealer.id || '') === current)) return;
    if (current) setActiveDealerId('', { persistAssigned: true });
    // Super Admin starts on the first available dealer so dealer-specific
    // screens never inherit the dashboard's All Dealers option by default.
    if (dealers.length === 1 || normalizeUiRole(state.user?.role) === 'super_admin') {
      setActiveDealerId(dealers[0]?.dealerCode || dealers[0]?.code || dealers[0]?.id || '');
    }
  }

  function renderActiveDealerSwitch() {
    const select = $('#activeDealerSwitch');
    if (!select) return;
    const dealers = availableActiveDealers();
    select.hidden = isAdminUser() || !dealers.length;
    if (select.hidden) return;
    const selected = activeDealerId();
    select.innerHTML = dealers.length > 1
      ? '<option value="">Select Dealer</option>'
      : '';
    select.innerHTML += dealers.map((dealer) => (
      `<option value="${escapeHtml(dealer.dealerCode || dealer.code || dealer.id || '')}">${escapeHtml(formatDealerDisplay(dealer))}</option>`
    )).join('');
    if (selected) setDealerSelectValue(select, selected);
  }

  async function switchActiveDealer(dealerCode) {
    const next = cleanDealerCode(dealerCode || '');
    if (!next || next === activeDealerId()) return;
    const counts = syncCounts();
    if (counts.total && !window.confirm(`Pending scans exist for ${activeDealerId() || 'current dealer'}. Switch dealer now?`)) {
      renderActiveDealerSwitch();
      return;
    }
    setActiveDealerId(next);
    clearScopedLiveCaches({ clearReportCache: true });
    state.dashboardDealerCode = next;
    state.activeAudit = null;
    syncScanDealerScope(next);
    state.selectedProductGroupSummary = null;
    state.productGroupDetailRows = [];
    state.productGroupDetailTotals = null;
    renderProductGroupDetails({ rows: [], totals: {} });
    const jobs = [];
    if ($('#scan')?.classList.contains('active')) jobs.push(loadScanHistory());
    if ($('#localPartEntry')?.classList.contains('active')) {
      syncLocalPartFormIdentity();
      jobs.push(loadLocalPartHistory({ page: 1 }));
    }
    if ($('#syncCenter')?.classList.contains('active')) jobs.push(loadSyncStatus());
    if ($('#devices')?.classList.contains('active')) jobs.push(loadDevices());
    await Promise.all(jobs.map((job) => job.catch((error) => toast(error.message, 'error'))));
  }

  function updateActiveAuditUi() {
    const audit = state.activeAudit;
    const selectedDealer = activeDealer();
    const selectedCode = cleanDealerCode(selectedDealer?.dealerCode || selectedDealer?.code || selectedDealer?.id || dashboardScopeDealerCode());
    const matchingAudit = audit && (!selectedCode || cleanDealerCode(audit.dealerCode) === selectedCode) ? audit : null;
    const auditLabel = matchingAudit
      ? `${formatDealerDisplay(matchingAudit)} · Audit ${matchingAudit.auditId} · ${matchingAudit.auditStatus || 'ACTIVE'}`
      : '';
    if (selectedDealer) {
      $$('.dealerSelect').forEach((select) => {
        // Reconciliation has its own active-audit scope. Do not replace a
        // user-selected reconciliation dealer when the dashboard audit state
        // refreshes in the background.
        if (isReconciliationDealerSelect(select)) {
          syncDealerSelectDisplay(select);
          return;
        }
        if (select.closest('#reportFilters') && isAdminUser()) return;
        if (['dashboardDealerSelect', 'dashboardAuditDealerSelect'].includes(select.id) && state.dashboardDealerCode) {
          setDealerSelectValue(select, state.dashboardDealerCode);
          syncDealerSelectDisplay(select);
          return;
        }
        setDealerSelectValue(select, selectedDealer.dealerCode || selectedDealer.code || selectedDealer.id || '');
        syncDealerSelectDisplay(select);
      });
      setLivePill('activeAuditBadge', matchingAudit ? auditLabel : `${formatDealerDisplay(selectedDealer)} · No active audit`, Boolean(matchingAudit));
      setLivePill('pairingConnectionStatus', matchingAudit ? 'Ready' : 'No active audit', Boolean(matchingAudit));
      setDashboardKpiValue('dashActiveAuditDealer', matchingAudit ? auditLabel : formatDealerDisplay(selectedDealer));
      setText('pairingActiveAudit', matchingAudit ? auditLabel : `${formatDealerDisplay(selectedDealer)} · No active audit`);
      setText('pairingStatusText', matchingAudit ? 'Mobile sync enabled' : 'Mobile sync disabled');
      setText('sideActiveAuditDealer', formatDealerDisplay(selectedDealer));
      setText('sideActiveAuditStatus', matchingAudit ? `Audit ${matchingAudit.auditId} · ${matchingAudit.auditStatus || 'ACTIVE'}` : 'No active audit');
    } else if (audit && audit.dealerCode) {
      setLivePill('activeAuditBadge', auditLabel, true);
      setLivePill('pairingConnectionStatus', 'Ready', true);
      setDashboardKpiValue('dashActiveAuditDealer', formatDealerDisplay(audit));
      setText('pairingActiveAudit', auditLabel);
      setText('pairingStatusText', 'Mobile sync enabled');
      setText('sideActiveAuditDealer', formatDealerDisplay(audit));
      setText('sideActiveAuditStatus', `Audit ${audit.auditId} · ${audit.auditStatus || 'ACTIVE'}`);
      const createUserDealerAccess = $('#createUserForm [name="dealerAccess"]');
      if (createUserDealerAccess && !Array.from(createUserDealerAccess.selectedOptions || []).length) {
        setMultiSelectValues(createUserDealerAccess, [audit.dealerCode]);
      }
      $$('.dealerSelect').forEach((select) => {
        if (isReconciliationDealerSelect(select)) return;
        if (select.closest('#reportFilters')) return;
        const current = cleanDealerCode(select.value || '');
        if (!current || (current === 'ALL' && !select.closest('#reportFilters'))) {
          setDealerSelectValue(select, audit.dealerCode);
        }
      });
    } else {
      setLivePill('activeAuditBadge', 'No active audit', false);
      setLivePill('pairingConnectionStatus', 'No active audit', false);
      setDashboardKpiValue('dashActiveAuditDealer', '-');
      setText('pairingActiveAudit', 'No active audit');
      setText('pairingStatusText', 'Mobile sync disabled');
      setText('sideActiveAuditDealer', 'No active audit');
      setText('sideActiveAuditStatus', 'Mobile sync disabled');
    }
    updateDashboardScopeSummary();
    syncLocalPartFormIdentity();
    restoreManualScanBin();
    updateAuditPriceRefreshUi();
  }

  async function loadActiveAudit(options = {}) {
    try {
      const dealerCode = cleanDealerCode(options.dealerCode || dashboardScopeDealerCode() || activeDealerId());
      if (!dealerCode) {
        state.activeAudit = null;
        updateActiveAuditUi();
        return null;
      }
      const data = await api(`/api/audit/active?dealerCode=${encodeURIComponent(dealerCode)}`);
      if (!data.success) {
        const message = data.message || 'No active audit found. Please start audit from PC Admin.';
        if (options.allowMissing && /no active audit/i.test(message)) {
          state.activeAudit = null;
          updateActiveAuditUi();
          return null;
        }
        throw new Error(message);
      }
      state.activeAudit = data;
      updateActiveAuditUi();
      return data;
    } catch (error) {
      state.activeAudit = null;
      updateActiveAuditUi();
      if (options.allowMissing && /no active audit/i.test(error.message || '')) return null;
      if (!options.silent) toast(error.message, 'error');
      throw error;
    }
  }

  function localPartUserName() {
    return state.user ? state.user.name || state.user.username || state.user.email || '' : '';
  }

  function activeAuditIdForDealer(dealerCode) {
    const code = cleanDealerCode(dealerCode);
    if (!code) return '';
    if (state.activeAudit && cleanDealerCode(state.activeAudit.dealerCode) === code) {
      return clean(state.activeAudit.auditId || '');
    }
    const dealer = dealerByCode(code);
    return clean(dealer && (dealer.currentAuditId || dealer.auditId) || '');
  }

  function localPartSelectedDealer(form = $('#localPartForm')) {
    return cleanDealerCode($('[name="dealerCode"]', form)?.value || selectedScanDealerCode() || currentDealerCode());
  }

  function localPartReferenceAuditId(dealerCode = localPartSelectedDealer()) {
    const code = cleanDealerCode(dealerCode);
    if (state.activeAudit && cleanDealerCode(state.activeAudit.dealerCode) === code) return clean(state.activeAudit.auditId || '');
    const dealer = dealerByCode(code);
    return clean(dealer && (dealer.currentAuditId || dealer.auditId) || '');
  }

  function syncLocalPartFormIdentity() {
    const form = $('#localPartForm');
    if (!form) return;
    const dealerCode = localPartSelectedDealer(form);
    const referenceField = $('[name="referenceAuditId"]', form);
    const enteredByField = $('[name="enteredByName"]', form);
    if (referenceField) referenceField.value = localPartReferenceAuditId(dealerCode);
    if (enteredByField) enteredByField.value = localPartUserName();
  }

  function resetLocalPartForm(options = {}) {
    const form = $('#localPartForm');
    if (!form) return;
    const dealerCode = options.dealerCode || localPartSelectedDealer(form) || selectedScanDealerCode() || currentDealerCode();
    const selectedBin = cleanDealerCode($('#barcodeBinLocation')?.value || '');
    form.reset();
    state.localPartEditingId = '';
    $('[name="id"]', form).value = '';
    $('[name="quantity"]', form).value = '1.000';
    $('[name="mrp"]', form).value = '0.00';
    $('[name="dlc"]', form).value = '0.00';
    $('[name="binLocation"]', form).value = selectedBin;
    $('[name="partNumber"]', form).disabled = !selectedBin;
    if (dealerCode) setDealerSelectValue($('[name="dealerCode"]', form), dealerCode);
    syncLocalPartFormIdentity();
    const button = $('#localPartSaveBtn');
    if (button) button.textContent = 'Save Local Part';
    const message = $('#localPartFormMessage');
    if (message && options.keepMessage !== true) {
      message.className = 'form-message';
      message.textContent = '';
    }
    if (options.focus === true) requestAnimationFrame(() => (selectedBin ? $('[name="partNumber"]', form) : $('[name="binLocation"]', form))?.focus({ preventScroll: true }));
  }

  async function loadLocalPartCategories() {
    const select = $('#localPartForm [name="category"]');
    if (!select || select.dataset.loaded === 'true') return;
    const current = select.value;
    try {
      const data = await api('/api/master/categories');
      const categories = Array.isArray(data.categories) ? data.categories : [];
      select.innerHTML = '<option value="">Select category</option>' + categories.map((category) =>
        `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`).join('');
      if (current && !categories.includes(current)) select.add(new Option(current, current));
      select.value = current;
      select.dataset.loaded = 'true';
    } catch (error) {
      console.warn('Local Part categories could not be loaded', error);
    }
  }

  function localPartHistoryQuery(page = state.localPartPage || 1) {
    const form = $('#localPartHistoryFilters');
    const values = form ? formObject(form) : {};
    const params = new URLSearchParams();
    const dealerCode = cleanDealerCode(values.dealerCode || localPartSelectedDealer());
    if (dealerCode && dealerCode !== 'ALL') params.set('dealerCode', dealerCode);
    ['fromDate', 'toDate', 'partNumber', 'userName', 'status'].forEach((key) => {
      const value = clean(values[key]);
      if (value) params.set(key, value);
    });
    params.set('page', String(Math.max(1, Number(page || 1))));
    params.set('limit', '25');
    params.set('sortBy', 'createdAt');
    params.set('sortDir', 'desc');
    return params;
  }

  function localPartQuantity(value) {
    const number = Number(value || 0);
    return Number.isFinite(number) ? number.toFixed(3) : '0.000';
  }

  function renderLocalPartHistory(data = {}) {
    const rows = Array.isArray(data.entries) ? data.entries : [];
    state.localPartRows = rows;
    state.localPartPage = Number(data.pagination?.page || 1);
    state.localPartTotalPages = Number(data.pagination?.totalPages || 1);
    state.localPartHistoryLoaded = true;
    const canManage = isAdminUser();
    $('#localPartHistoryRows').innerHTML = rows.map((row) => `
      <tr data-local-part-id="${escapeHtml(row.id)}">
        <td>${escapeHtml(row.entryDate || '')}</td>
        <td>${escapeHtml(row.entryTime || '')}</td>
        <td>${escapeHtml(row.dealerCode || '')}</td>
        <td>${escapeHtml(row.referenceAuditId || '-')}</td>
      <td>${escapeHtml(row.binLocation || '-')}</td>
        <td>${escapeHtml(row.partNumber || '')}</td>
        <td>${escapeHtml(row.partDescription || '')}</td>
      <td>${escapeHtml(row.category || '-')}</td>
        <td data-type="number">${escapeHtml(localPartQuantity(row.quantity))}</td>
        <td data-type="number">${escapeHtml(money2(row.mrp))}</td>
        <td data-type="number">${escapeHtml(money2(row.totalMrpValue))}</td>
        <td data-type="number">${escapeHtml(money2(row.dlc))}</td>
        <td data-type="number">${escapeHtml(money2(row.totalDlcValue))}</td>
        <td>${escapeHtml(row.enteredByName || '')}</td>
        <td>${escapeHtml(row.remarks || '')}</td>
        <td><span class="status-pill ${row.status === 'DELETED' ? 'danger' : 'success'}">${escapeHtml(row.status || 'ACTIVE')}</span></td>
        <td>${canManage && row.status !== 'DELETED' ? `<button class="btn light local-part-edit" type="button" data-id="${escapeHtml(row.id)}">Edit</button>` : '-'}</td>
        <td>${canManage && row.status !== 'DELETED' ? `<button class="btn danger-soft local-part-delete" type="button" data-id="${escapeHtml(row.id)}">Delete</button>` : '-'}</td>
      </tr>
    `).join('') || '<tr><td colspan="18" class="muted">No Local Part entries found for selected filter</td></tr>';
    const summary = data.summary || {};
    setText('localPartTotalQuantity', localPartQuantity(summary.grandTotalQuantity));
    setText('localPartTotalMrpValue', money2(summary.grandTotalMrpValue || 0));
    setText('localPartTotalDlcValue', money2(summary.grandTotalDlcValue || 0));
    setText('localPartPageInfo', `Page ${state.localPartPage} of ${state.localPartTotalPages}`);
    $('#localPartPrevPage').disabled = state.localPartPage <= 1;
    $('#localPartNextPage').disabled = state.localPartPage >= state.localPartTotalPages;
    enhanceDataTable($('#localPartHistoryTable'), 'daksh_table_local_part_history');
  }

  async function loadLocalPartHistory(options = {}) {
    const page = Math.max(1, Number(options.page || state.localPartPage || 1));
    const data = await api(`/api/local-parts?${localPartHistoryQuery(page).toString()}`);
    renderLocalPartHistory(data);
    return data;
  }

  function markLocalPartsReportStale() {
    state.localPartsReportStale = true;
    Array.from(state.reportCache.keys()).forEach((key) => {
      if (String(key).startsWith('local-parts|')) state.reportCache.delete(key);
    });
  }

  async function refreshLocalPartsReportIfVisible() {
    if (!$('#reports')?.classList.contains('active') || activeReportType() !== 'local-parts') return;
    await loadReport({ forceRefresh: true, showLoading: false });
  }

  function localPartPayload(form) {
    const values = formObject(form);
    return {
      dealerCode: cleanDealerCode(values.dealerCode),
      partNumber: clean(values.partNumber).toUpperCase(),
      binLocation: cleanDealerCode(values.binLocation),
      category: clean(values.category),
      quantity: clean(values.quantity),
      mrp: clean(values.mrp),
      dlc: clean(values.dlc),
      partDescription: clean(values.partDescription),
      remarks: clean(values.remarks)
    };
  }

  async function saveLocalPart(form) {
    const payload = localPartPayload(form);
    const editingId = state.localPartEditingId || clean($('[name="id"]', form)?.value);
    const message = $('#localPartFormMessage');
    if (message) {
      message.className = 'form-message loading';
      message.textContent = editingId ? 'Updating Local Part...' : 'Saving Local Part...';
    }
    setScanFormSubmitting(form, true);
    try {
      const data = await api(editingId ? `/api/local-parts/${encodeURIComponent(editingId)}` : '/api/local-parts', {
        method: editingId ? 'PUT' : 'POST',
        body: payload
      });
      if (message) {
        message.className = 'form-message success';
        message.textContent = data.message || (editingId ? 'Local Part updated' : 'Local Part saved');
      }
      const dealerCode = payload.dealerCode;
      markLocalPartsReportStale();
      resetLocalPartForm({ dealerCode, keepMessage: true });
      const historyDealer = $('#localPartHistoryFilters [name="dealerCode"]');
      if (historyDealer && dealerCode) setDealerSelectValue(historyDealer, dealerCode);
      state.localPartPage = 1;
      await loadLocalPartHistory({ page: 1 });
      await refreshLocalPartsReportIfVisible();
      toast(data.message || 'Local Part saved', 'success');
      return data;
    } finally {
      setScanFormSubmitting(form, false);
      const button = $('#localPartSaveBtn');
      if (button && !state.localPartEditingId) button.textContent = 'Save Local Part';
    }
  }

  async function editLocalPart(id) {
    const data = await api(`/api/local-parts/${encodeURIComponent(id)}`);
    const entry = data.entry || {};
    const form = $('#localPartForm');
    state.localPartEditingId = entry.id || id;
    $('[name="id"]', form).value = state.localPartEditingId;
    setDealerSelectValue($('[name="dealerCode"]', form), entry.dealerCode || '');
    $('[name="referenceAuditId"]', form).value = entry.referenceAuditId || '';
    $('[name="binLocation"]', form).value = entry.binLocation || '';
    $('[name="category"]', form).value = entry.category || '';
    $('[name="partNumber"]', form).value = entry.partNumber || '';
    $('[name="quantity"]', form).value = localPartQuantity(entry.quantity);
    $('[name="mrp"]', form).value = Number(entry.mrp || 0).toFixed(2);
    $('[name="dlc"]', form).value = Number(entry.dlc || 0).toFixed(2);
    $('[name="partDescription"]', form).value = entry.partDescription || '';
    $('[name="remarks"]', form).value = entry.remarks || '';
    $('[name="enteredByName"]', form).value = entry.enteredByName || localPartUserName();
    $('#localPartSaveBtn').textContent = 'Update Local Part';
    $('#localPartFormMessage').className = 'form-message';
    $('#localPartFormMessage').textContent = 'Editing Local Part entry';
    form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function deleteLocalPart(id) {
    const row = state.localPartRows.find((entry) => entry.id === id);
    const label = row ? `${row.partNumber} (${row.quantity})` : 'this Local Part entry';
    if (!window.confirm(`Delete ${label}? This will keep a traceable soft-deleted record.`)) return;
    const data = await api(`/api/local-parts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    markLocalPartsReportStale();
    if (state.localPartEditingId === id) resetLocalPartForm();
    await loadLocalPartHistory({ page: state.localPartPage });
    await refreshLocalPartsReportIfVisible();
    toast(data.message || 'Local Part deleted', 'success');
  }

  function resolveMobileScannerUrl(info = {}) {
    const serverUrl = info.serverUrl || (info.ip && info.port ? `http://${info.ip}:${info.port}` : '');
    if (info.mobileWebUrl) return info.mobileWebUrl;
    if (info.mobileScannerUrl) return info.mobileScannerUrl;
    if (info.scanUrl) return info.scanUrl;
    if (serverUrl) return `${String(serverUrl).replace(/\/+$/, '')}/mobile-web`;
    return `${window.location.origin.replace(/\/+$/, '')}/mobile-web`;
  }

  function dashboardWelcomeText() {
    return `Welcome back, ${roleDisplayName(state.user && state.user.role)}`;
  }

  function updateSystemSubline() {
    const node = $('#systemSubline');
    if (!node) return;
    if ($('#dashboard')?.classList.contains('active')) {
      node.textContent = dashboardWelcomeText();
      return;
    }
    const mobileScannerUrl = resolveMobileScannerUrl(state.serverInfo || {});
    node.textContent = mobileScannerUrl ? `Mobile scanner: ${mobileScannerUrl}` : '';
  }

  function applyServerInfo(info = {}) {
    const serverUrl = info.serverUrl || (info.ip && info.port ? `http://${info.ip}:${info.port}` : '');
    const mobileScannerUrl = resolveMobileScannerUrl({ ...state.serverInfo, ...info, serverUrl });
    state.serverInfo = {
      ...state.serverInfo,
      ...info,
      serverUrl,
      mobileScannerUrl
    };
    setText('pairingServerIp', state.serverInfo.ip || 'Unavailable');
    setText('pairingServerPort', state.serverInfo.port || '3001');
    setText('pairingServerUrl', serverUrl || 'Unavailable');
    const serverAddressLink = $('#pairingServerUrl');
    if (serverAddressLink) serverAddressLink.href = serverUrl || '#';
    setText('pairingMobileScannerUrl', mobileScannerUrl || 'Unavailable');
    const mobileWebInput = $('#mobileWebScannerUrl');
    if (mobileWebInput) mobileWebInput.value = mobileScannerUrl || 'Unavailable';
    const mobileWebLink = $('#openMobileWebScannerBtn');
    if (mobileWebLink) mobileWebLink.href = mobileScannerUrl || '/mobile-web';
    setText('pairingHealthUrl', state.serverInfo.healthUrl || (serverUrl ? `${serverUrl}/api/health` : 'Unavailable'));
    setText('syncServerIp', state.serverInfo.ip || 'Unavailable');
    setText('syncServerPort', state.serverInfo.port || '3001');
    setText('syncServerUrlText', serverUrl || 'Unavailable');
    setText('syncMobileScannerUrlText', mobileScannerUrl || 'Unavailable');
    updateSystemSubline();
  }

  function setDashboardHealthRow(name, label, stateName = 'ok') {
    setDashboardKpiValue(`dashboardHealth${name}`, label);
    const row = $(`#dashboardHealth${name}Row`);
    if (!row) return;
    row.classList.remove('is-checking', 'is-warning', 'is-error');
    if (stateName === 'checking') row.classList.add('is-checking');
    if (stateName === 'warning') row.classList.add('is-warning');
    if (stateName === 'error') row.classList.add('is-error');
  }

  function updateDashboardHealth(data = {}) {
    const serverStatus = String(data.server || data.serverStatus || '').trim().toLowerCase();
    const databaseStatus = String(data.db || data.database || data.databaseStatus || data.postgresStatus || '').trim().toLowerCase();
    const serverKnown = Boolean(serverStatus);
    const databaseKnown = Boolean(databaseStatus);
    const serverOk = ['online', 'ok', 'ready', 'connected'].includes(serverStatus);
    const databaseOk = ['connected', 'online', 'ok', 'ready'].includes(databaseStatus);
    const connectedDevices = Math.max(0, Number(data.connectedDevices ?? data.mobileConnectedDevices ?? state.activeDeviceCount ?? 0) || 0);
    const pending = Math.max(0, Number(data.pending ?? data.pendingSync ?? 0) || 0);
    const failed = Math.max(0, Number(data.failed ?? data.failedSync ?? 0) || 0);
    const storageStatus = String(data.storageStatus || (data.storage && data.storage.status) || '').trim().toLowerCase();

    setDashboardHealthRow('Server', serverKnown ? (serverOk ? 'Online' : 'Offline') : 'Checking', serverKnown ? (serverOk ? 'ok' : 'error') : 'checking');
    setDashboardHealthRow('Database', databaseKnown ? (databaseOk ? 'Online' : 'Offline') : 'Checking', databaseKnown ? (databaseOk ? 'ok' : 'error') : 'checking');
    setDashboardHealthRow('Scanner', serverKnown ? (serverOk ? (connectedDevices ? `${wholeNumber(connectedDevices)} Online` : 'Ready') : 'Offline') : 'Checking', serverKnown ? (serverOk ? 'ok' : 'error') : 'checking');
    setDashboardHealthRow('Sync', failed ? `${wholeNumber(failed)} Failed` : (pending ? `${wholeNumber(pending)} Pending` : 'Healthy'), failed ? 'error' : (pending ? 'warning' : 'ok'));
    setDashboardHealthRow('Storage', storageStatus ? ({ normal: 'Normal', warning: 'Low', low: 'Critical', unavailable: 'Unavailable' }[storageStatus] || storageStatus) : 'Checking', !storageStatus ? 'checking' : (storageStatus === 'normal' ? 'ok' : (storageStatus === 'warning' || storageStatus === 'unavailable' ? 'warning' : 'error')));

    const pageStatus = $('#dashboardPageStatus');
    const known = serverKnown && databaseKnown;
    const operational = known && serverOk && databaseOk && !failed && storageStatus !== 'low';
    if (pageStatus) {
      pageStatus.classList.toggle('is-checking', !known);
      pageStatus.classList.toggle('is-degraded', known && !operational);
    }
    setText('dashboardPageStatusText', !known ? 'Checking system' : (operational ? 'System Operational' : 'System Needs Attention'));
  }

  async function loadHealth() {
    let data;
    let lastHealthError = null;
    // Railway may accept the first page request before PostgreSQL has finished
    // waking and completing application initialization. Keep the dashboard in
    // its normal loading state during that short startup window, then report
    // offline only if readiness still has not returned.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        data = await api('/api/health');
        if (data.server === 'online' && data.db === 'connected') break;
        lastHealthError = new Error('Server or PostgreSQL is not connected');
      } catch (error) {
        lastHealthError = error;
      }
      if (attempt < 7) await new Promise((resolve) => setTimeout(resolve, Math.min(5000, 500 * (attempt + 1))));
    }
    if (!data) throw lastHealthError || new Error('Server health check failed');
    applyServerInfo(data);
    updateDashboardHealth(data);
    const serverOk = data.server === 'online';
    const dbOk = data.db === 'connected';
    setLivePill('syncServerStatus', serverOk ? 'Connected' : 'Offline', serverOk);
    setLivePill('syncDatabaseStatus', dbOk ? 'Connected' : 'Offline', dbOk);
    setDashboardSyncStatus(serverOk && dbOk ? 'Synced' : 'Failed', serverOk && dbOk);
    if (!serverOk || !dbOk) throw new Error('Server or PostgreSQL is not connected');
    if (isLocalhostUrl(data.serverUrl)) {
      throw new Error('Use automatic discovery, daksh.local, or the temporary pairing QR for mobile.');
    }
    return data;
  }

  function readJsonStorage(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem(key) || JSON.stringify(fallback));
    } catch (error) {
      return fallback;
    }
  }

  function writeJsonStorage(key, value) {
    localStorage.setItem(key, JSON.stringify(value));
  }

  function activeAuditIdForScope() {
    return String((state.activeAudit && state.activeAudit.auditId) || (activeDealer() && activeDealer().currentAuditId) || 'activeAudit').trim() || 'activeAudit';
  }

  function scopedStorageKey(baseKey) {
    const dealerCode = activeDealerId();
    if (!dealerCode) return baseKey;
    return `${baseKey}:${dealerCode}:${activeAuditIdForScope()}`;
  }

  function getSyncQueue() {
    const queue = readJsonStorage(scopedStorageKey(SYNC_QUEUE_KEY), []);
    return Array.isArray(queue) ? queue : [];
  }

  function saveSyncQueue(queue) {
    writeJsonStorage(scopedStorageKey(SYNC_QUEUE_KEY), queue);
    renderSyncQueue();
  }

  function getSyncLog() {
    const log = readJsonStorage(scopedStorageKey(SYNC_LOG_KEY), []);
    return Array.isArray(log) ? log : [];
  }

  function addSyncLog(entry) {
    const logs = getSyncLog();
    logs.unshift({
      time: new Date().toISOString(),
      partNumber: entry.partNumber || '',
      upiId: entry.upiId || '',
      dealer: entry.dealer || entry.dealerCode || '',
      status: entry.status || '',
      errorMessage: entry.errorMessage || ''
    });
    writeJsonStorage(scopedStorageKey(SYNC_LOG_KEY), logs.slice(0, 200));
    renderSyncLog();
  }

  function getConnectionLog() {
    return readJsonStorage(CONNECTION_LOG_KEY, []);
  }

  function addConnectionLog(message, type = 'success') {
    const logs = getConnectionLog();
    logs.unshift({ time: new Date().toISOString(), message, type });
    writeJsonStorage(CONNECTION_LOG_KEY, logs.slice(0, 80));
    renderConnectionLog();
  }

  function renderConnectionLog() {
    const body = $('#connectionLogRows');
    if (!body) return;
    // Overview intentionally stays a concise operational feed. Full scanner
    // history is loaded separately in the Activity logs tab.
    body.innerHTML = getConnectionLog().slice(0, 6).map((log) => `
      <div class="connection-log-item ${escapeHtml(log.type || 'success')}">
        <span>${escapeHtml(dateTime(log.time))}</span>
        <strong>${escapeHtml(log.message)}</strong>
      </div>
    `).join('') || '<div class="muted">No connection logs yet.</div>';
  }

  async function clearConnectionLogs() {
    if (!window.confirm('Clear offline connection logs for this dealer? Inventory and audit records will remain.')) return;
    const data = await api('/api/scanner-network/logs/clear', { method: 'POST', body: { dealerCode: state.activeDealerId } });
    localStorage.removeItem(CONNECTION_LOG_KEY);
    writeJsonStorage(CONNECTION_LOG_KEY, []);
    renderConnectionLog();
    const scannerRows = $('#scannerLogRows');
    if (scannerRows) scannerRows.innerHTML = '<div class="muted">No scanner logs yet.</div>';
    toast(`Connection logs cleared${data.deletedCount ? ` (${data.deletedCount} scanner log rows)` : ''}`);
    await loadScannerLogs().catch(() => null);
  }

  function extractUpiIdFromText(payload) {
    const raw = String(payload.rawScan || payload.rawScanString || payload.rawBarcode || payload.rawQR || payload.rawUpi || payload.scanText || '');
    if (raw) {
      const parser = window && window.DakshScanParser ? window.DakshScanParser : null;
      const parsed = parser ? parser.parseScanValue(raw) : null;
      if (parsed && parsed.type === 'UPI' && parsed.upiId) return normalizePartText(parsed.upiId).split('::')[0];
      const match = raw.match(/(?:upi|upid|upiid|txn|txnid|transaction|scanid)\s*[:=#-]?\s*([a-z0-9._/-]+)/i);
      if (match) return match[1].trim().toUpperCase().split('::')[0];
    }
    const direct = payload.upiCode || payload.upiNo || payload.upiId || payload.upiID || payload.upiScanId || payload.transactionId || payload.txnId;
    const value = String(direct || '').trim().toUpperCase().split('::')[0];
    const part = normalizePartText(payload.partNumber || payload.part || payload.normalizedPartNumber || '');
    if (!value || (part && value === part)) return '';
    return value;
  }

  function buildClientSyncKey(payload) {
    const timestamp = payload.timestamp || new Date().toISOString();
    return [
      payload.dealerCode || 'NO-DEALER',
      payload.upiId || 'NO-UPI',
      payload.partNumber || payload.part || 'NO-PART',
      payload.scanType || payload.type || 'INWARD',
      timestamp
    ].map((value) => String(value).trim().toUpperCase().replace(/\s+/g, '_')).join('|');
  }

  function normalizePartText(value) {
    return String(value || '').trim().toUpperCase();
  }

  function barcodeScanKey(scan = {}) {
    if (scan.barcodeIdentityKind === 'SKU' || window.DakshScanParser?.parseHeroSkuLabel(scan.rawScan || scan.rawScanString || '')) return '';
    const dealerCode = cleanDealerCode(scan.dealerCode || currentDealerCode() || '');
    const partNumber = normalizePartText(scan.partNumber || scan.part || scan.normalizedPartNumber || '');
    const auditId = String(scan.auditId || activeAuditIdForScope() || '').trim();
    const upiId = normalizePartText(extractUpiIdFromText(scan) || scan.upiId || scan.upiNo || '');
    const raw = normalizePartText(scan.rawScan || scan.rawScanString || scan.rawBarcode || scan.rawScanValue || scan.barcodeValue || scan.scanText || '');
    if (upiId) return ['UPI', upiId].join('|');
    if (/^MANUAL[:|#-]/i.test(String(scan.rawScan || scan.rawScanString || ''))) return '';
    if (raw && raw !== partNumber) return ['RAW', raw].join('|');
    const id = cleanId(scan.id || scan._id || scan.uniqueScanId || scan.scanId || scan.syncKey || scan.localId || scan.uniqueLocalId || '');
    return id ? [dealerCode || 'NO-DEALER', auditId || 'NO-AUDIT', 'ID', id].join('|') : '';
  }

  function suppressTimedKey(map, key, ttlMs = 3000) {
    if (!key) return false;
    const now = Date.now();
    const until = Number(map.get(key) || 0);
    if (until > now) return true;
    const nextUntil = now + ttlMs;
    map.set(key, nextUntil);
    setTimeout(() => {
      if (map.get(key) === nextUntil) map.delete(key);
    }, ttlMs + 50);
    return false;
  }

  function lockBarcodeScan(scan = {}, ttlMs = 3000) {
    return suppressTimedKey(state.barcodeScanLocks, barcodeScanKey(scan), ttlMs);
  }

  function lockBarcodeDuplicateNotice(scan = {}, ttlMs = 3000) {
    return suppressTimedKey(state.barcodeDuplicateLocks, barcodeScanKey(scan), ttlMs);
  }

  function barcodeDuplicateMessage(existing = {}) {
    void existing;
    return 'This QR code is already scanned.';
  }

  function normalizeQueuedHistoryScan(scan = {}) {
    const syncStatus = String(scan.localStatus || scan.syncStatus || '').trim().toLowerCase();
    const displayStatus = ['synced', 'failed', 'duplicate', 'rejected'].includes(syncStatus) ? syncStatus : 'pending';
    const timestamp = scan.timestamp || scan.createdAt || scan.scanTime || new Date().toISOString();
    return {
      ...scan,
      timestamp,
      createdAt: scan.createdAt || timestamp,
      scanTime: scan.scanTime || timestamp,
      syncStatus: displayStatus,
      synced: displayStatus === 'synced',
      isSynced: displayStatus === 'synced',
      scanStatus: displayStatus === 'failed'
        ? 'FAILED'
        : displayStatus === 'duplicate'
          ? 'DUPLICATE_BLOCKED'
          : (scan.scanStatus || 'ACCEPTED'),
      localQueued: ['pending', 'failed'].includes(displayStatus)
    };
  }

  function scanHistoryRecordKey(scan = {}) {
    const upiKey = barcodeScanKey(scan);
    if (upiKey) return upiKey;
    const explicit = scan._id || scan.scanId || scan.uniqueScanId || scan.localId || scan.rowId || scan.id || scan.syncKey || '';
    if (explicit) return explicit;
    return normalizePartText(scan.rawScan || scan.rawScanString || scan.rawBarcode || scan.rawScanValue || '');
  }

  function scanHistoryRecordId(scan = {}) {
    const explicit = scan._id || scan.scanId || scan.uniqueScanId || scan.localId || scan.rowId || scan.id || '';
    return String(explicit || '').trim();
  }

  function scanHistoryRecordIdentity(scan = {}) {
    const id = scanHistoryRecordId(scan);
    return {
      key: scanHistoryRecordKey(scan),
      barcodeKey: barcodeScanKey(scan),
      id,
      scanId: String(scan.scanId || scan.uniqueScanId || scan._id || '').trim(),
      uniqueScanId: String(scan.uniqueScanId || scan.scanId || scan._id || '').trim(),
      syncKey: String(scan.syncKey || '').trim(),
      localId: String(scan.localId || '').trim()
    };
  }

  function scanHistoryRecordMatches(candidate = {}, reference = {}) {
    const left = scanHistoryRecordIdentity(candidate);
    const right = scanHistoryRecordIdentity(reference);
    if (left.key && right.key && left.key === right.key) return true;
    if (left.barcodeKey && right.barcodeKey && left.barcodeKey === right.barcodeKey) return true;
    if (left.scanId && right.scanId && left.scanId === right.scanId) return true;
    if (left.uniqueScanId && right.uniqueScanId && left.uniqueScanId === right.uniqueScanId) return true;
    if (left.id && right.id && left.id === right.id) return true;
    if (left.syncKey && right.syncKey && left.syncKey === right.syncKey) return true;
    if (left.localId && right.localId && left.localId === right.localId) return true;
    return false;
  }

  function scanHistoryRecordAlreadyVisible(scan = {}) {
    const key = scanHistoryRecordKey(scan);
    if (!key) return false;
    return (state.scanHistoryRecords || []).some((item) => scanHistoryRecordKey(item) === key);
  }

  function removeScanHistoryRecords(scans = []) {
    const references = (Array.isArray(scans) ? scans : [scans]).filter(Boolean);
    if (!references.length) return { queueDeleted: 0, logDeleted: 0, historyDeleted: 0, streamDeleted: 0 };
    const matches = (record = {}) => references.some((reference) => scanHistoryRecordMatches(record, reference));
    const beforeQueue = getSyncQueue();
    const beforeLog = getSyncLog();
    const nextQueue = beforeQueue.filter((record) => !matches(record));
    const nextLog = beforeLog.filter((record) => !matches(record));
    saveSyncQueue(nextQueue);
    writeJsonStorage(scopedStorageKey(SYNC_LOG_KEY), nextLog);
    renderSyncLog();

    const beforeHistory = state.scanHistoryRecords || [];
    const beforeStream = state.scanStreamRecords || [];
    state.scanHistoryRecords = sortScanHistoryRecords(beforeHistory.filter((record) => !matches(record))).slice(0, 20);
    state.scanStreamRecords = beforeStream.filter((record) => !matches(record)).slice(0, 12);

    const historyBody = $('#scanHistoryRows');
    if (historyBody) {
      renderScanHistoryRecords(state.scanHistoryRecords, scanHistorySummary(state.scanHistoryRecords, {}));
    }
    renderScanStream(state.scanStreamRecords);

    return {
      queueDeleted: beforeQueue.length - nextQueue.length,
      logDeleted: beforeLog.length - nextLog.length,
      historyDeleted: beforeHistory.length - state.scanHistoryRecords.length,
      streamDeleted: beforeStream.length - state.scanStreamRecords.length
    };
  }

  function localQueuedScanHistoryRecords() {
    return [];
  }

  function localQueuedStreamRecords() {
    return [];
  }

  function mergeScanHistoryRecords(serverRecords = []) {
    const merged = [...localQueuedScanHistoryRecords(), ...(Array.isArray(serverRecords) ? serverRecords : [])];
    const seen = new Set();
    return merged.filter((scan) => {
      const key = scanHistoryRecordKey(scan);
      if (!key) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((left, right) => new Date(right.timestamp || right.createdAt || 0) - new Date(left.timestamp || left.createdAt || 0));
  }

  function mergeScanStreamRecords(scans = []) {
    const merged = [...localQueuedStreamRecords(), ...(Array.isArray(scans) ? scans : [])];
    const seen = new Set();
    return merged.filter((scan) => {
      const key = scanHistoryRecordKey(scan);
      if (!key) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((left, right) => new Date(right.timestamp || right.createdAt || 0) - new Date(left.timestamp || left.createdAt || 0)).slice(0, 12);
  }

  function barcodeDuplicateRecord(scan = {}) {
    const key = barcodeScanKey(scan);
    if (!key) return null;
    const queue = getSyncQueue().filter((item) => String(item.scanType || item.type || '').toUpperCase() !== 'VERIFICATION');
    const visibleHistory = state.scanHistoryRecords || [];
    const visibleStream = state.scanStreamRecords || [];
    const allRecords = queue.concat(visibleHistory, visibleStream);
    return allRecords.find((item) => barcodeScanKey(item) === key) || null;
  }

  function smartBinScanDecision(scan = {}) {
    return String(scan.smartBinDecision || scan.smartBinAction || scan.smartBinOverride || '').trim().toUpperCase();
  }

  function smartBinDecisionAllowsNewBin(scan = {}) {
    return ['SAVE_NEW_BIN', 'CONTINUE_NEW', 'ADD_ADDITIONAL'].includes(smartBinScanDecision(scan));
  }

  function smartBinDecisionUsesExistingBin(scan = {}) {
    return ['USE_EXISTING', 'USE_EXISTING_BIN'].includes(smartBinScanDecision(scan));
  }

  function smartBinRowCounted(row = {}) {
    const status = String(row.syncStatus || row.localStatus || row.status || '').trim().toLowerCase();
    if (['duplicate', 'failed-duplicate', 'failed', 'invalid', 'deleted', 'rejected'].includes(status)) return false;
    if (row.deletedAt || row.activeInventory === false) return false;
    const scanType = String(row.scanType || row.type || row.movementType || 'INWARD').trim().toUpperCase();
    if (!['INWARD', 'AUDIT', 'DAMAGE'].includes(scanType)) return false;
    return Number(row.qty ?? row.quantity ?? 1) > 0;
  }

  function localSmartBinSuggestion(scan = {}) {
    const partNumber = normalizePartText(scan.partNumber || scan.part || scan.normalizedPartNumber || '');
    const currentBin = cleanDealerCode(scan.binLocation || scan.bin || '');
    const dealerCode = cleanDealerCode(scan.dealerCode || currentDealerCode() || '');
    const auditId = String(scan.auditId || activeAuditIdForScope() || '').trim();
    if (!partNumber || !currentBin || !dealerCode || !auditId) return null;
    const currentKey = barcodeScanKey(scan);
    const rows = getSyncQueue()
      .concat(state.scanHistoryRecords || [])
      .concat(state.scanStreamRecords || []);
    const bins = new Map();
    rows.forEach((row) => {
      if (!smartBinRowCounted(row)) return;
      if (dealerCode && cleanDealerCode(row.dealerCode || row.dealer || '') !== dealerCode) return;
      if (auditId && String(row.auditId || row.audit || '').trim() !== auditId) return;
      if (normalizePartText(row.partNumber || row.part || row.normalizedPartNumber || '') !== partNumber) return;
      if (currentKey && barcodeScanKey(row) === currentKey) return;
      const rowBin = cleanDealerCode(row.binLocation || row.bin || '');
      if (!rowBin || rowBin === currentBin) return;
      const qty = Math.abs(Number(row.qty ?? row.quantity ?? 1) || 1);
      const existing = bins.get(rowBin) || {
        binLocation: rowBin,
        qty: 0,
        locationType: 'SECONDARY',
        partDescription: row.partDescription || row.partName || row.description || '',
        lastScanDate: row.timestamp || row.scanTime || row.createdAt || '',
        createdBy: row.userName || row.staffName || row.loginId || ''
      };
      existing.qty += qty;
      bins.set(rowBin, existing);
    });
    const existingBins = Array.from(bins.values())
      .sort((left, right) => Number(right.qty || 0) - Number(left.qty || 0) || String(left.binLocation).localeCompare(String(right.binLocation), undefined, { numeric: true, sensitivity: 'base' }))
      .map((row, index) => ({ ...row, locationType: index === 0 ? 'PRIMARY' : 'SECONDARY' }));
    if (!existingBins.length) return null;
    const existingBin = existingBins[0].binLocation;
    const existingBinText = existingBins.map((row) => row.binLocation).join(', ');
    return {
      success: true,
      shouldPrompt: true,
      promptTitle: 'PART ALREADY AVAILABLE IN OTHER BIN',
      dealerCode,
      auditId,
      partNumber,
      partDescription: existingBins.find((row) => row.partDescription)?.partDescription || scan.partDescription || scan.partName || '',
      currentBin,
      newBin: currentBin,
      existingBin,
      suggestedBin: existingBin,
      primaryBin: existingBin,
      existingBins,
      existingBinCount: existingBins.length,
      totalQty: existingBins.reduce((sum, row) => sum + Number(row.qty || 0), 0),
      sameBinExists: false,
      allowMultipleLocations: state.smartBinSettings?.allowMultipleLocations === undefined ? true : Boolean(state.smartBinSettings.allowMultipleLocations),
      reasonRequired: Boolean(state.smartBinSettings?.requireReason ?? true),
      maxAllowedLocationsPerPart: Math.max(1, Number.parseInt(String(state.smartBinSettings?.maxAllowedLocationsPerPart || 3), 10) || 3),
      message: `PART ${partNumber} IS AVAILABLE IN BIN ${existingBinText}\n\nWill you continue scanning in ${existingBinText} or continue with ${currentBin}?`
    };
  }

  function applySmartBinDecisionToScan(scan = {}, suggestion = {}, decision = {}, options = {}) {
    const action = String(decision.action || scan.smartBinDecision || '').trim().toUpperCase();
    const currentBin = cleanDealerCode(decision.currentBin || suggestion.currentBin || scan.binLocation || scan.bin || '');
    const selectedBin = cleanDealerCode(decision.selectedBin || suggestion.suggestedBin || suggestion.existingBin || currentBin || '');
    const finalBin = smartBinDecisionUsesExistingBin({ smartBinDecision: action }) && selectedBin ? selectedBin : currentBin;
    const existingBins = Array.isArray(decision.existingBins)
      ? decision.existingBins
      : (Array.isArray(suggestion.existingBins) ? suggestion.existingBins : []);
    const decisionAt = String(decision.decisionAt || new Date().toISOString());
    const checkedAt = String(decision.checkedAt || suggestion.checkedAt || new Date().toISOString());
    const decisionBy = String(decision.decisionBy || state.user?.name || state.user?.username || state.user?.email || '').trim();
    scan.smartBinEnabled = true;
    scan.smartBinSuggestedBin = cleanDealerCode(decision.suggestedBin || suggestion.suggestedBin || suggestion.existingBin || finalBin || currentBin || '');
    scan.smartBinCurrentBin = currentBin;
    scan.smartBinSelectedBin = finalBin || selectedBin || currentBin;
    scan.smartBinExistingBins = existingBins;
    scan.smartBinAllowMultipleLocations = suggestion.allowMultipleLocations === undefined ? true : Boolean(suggestion.allowMultipleLocations);
    scan.smartBinMaxAllowedLocationsPerPart = Math.max(1, Number.parseInt(String(suggestion.maxAllowedLocationsPerPart || 3), 10) || 3);
    scan.smartBinReasonRequired = options.reasonRequired === undefined
      ? (suggestion.reasonRequired === undefined ? true : Boolean(suggestion.reasonRequired))
      : Boolean(options.reasonRequired);
    scan.smartBinDecision = action;
    scan.smartBinReason = action === 'SAVE_NEW_BIN'
      ? 'User confirmed different bin'
      : String(decision.reason || 'User selected existing bin').trim();
    scan.smartBinCheckedAt = checkedAt;
    scan.smartBinDecisionAt = decisionAt;
    scan.smartBinDecisionBy = decisionBy;
    scan.smartBinLocationType = action === 'SAVE_NEW_BIN' ? 'SECONDARY' : 'PRIMARY';
    scan.smartBinIsSecondaryLocation = action === 'SAVE_NEW_BIN';
    scan.allowCrossBinDuplicate = scan.smartBinIsSecondaryLocation || Boolean(scan.allowCrossBinDuplicate);
    scan.smartBinAuditTrail = {
      enabled: true,
      decision: scan.smartBinDecision,
      reason: scan.smartBinReason,
      suggestedBin: scan.smartBinSuggestedBin,
      selectedBin: scan.smartBinSelectedBin,
      currentBin: scan.smartBinCurrentBin,
      existingBins: scan.smartBinExistingBins,
      allowMultipleLocations: scan.smartBinAllowMultipleLocations,
      maxAllowedLocationsPerPart: scan.smartBinMaxAllowedLocationsPerPart,
      reasonRequired: scan.smartBinReasonRequired,
      checkedAt,
      decisionAt,
      decisionBy,
      locationType: scan.smartBinLocationType,
      isSecondaryLocation: scan.smartBinIsSecondaryLocation
    };
    if (smartBinDecisionUsesExistingBin(scan) && finalBin) {
      scan.binLocation = finalBin;
      scan.bin = finalBin;
    }
    return scan;
  }

  function removeQueuedBarcodeScan(scan = {}) {
    const key = barcodeScanKey(scan);
    const syncKey = clean(scan.syncKey || '');
    const localId = clean(scan.localId || '');
    if (!key && !syncKey && !localId) return;
    const nextQueue = getSyncQueue().filter((item) => {
      if (syncKey && item.syncKey === syncKey) return false;
      if (localId && item.localId === localId) return false;
      return key ? barcodeScanKey(item) !== key : true;
    });
    saveSyncQueue(nextQueue);
  }

  function replaceVisibleBarcodeScan(scan = {}, replacement = {}) {
    const key = scanHistoryRecordKey(scan);
    const replace = (records = []) => {
      let replaced = false;
      const next = records.map((item) => {
        if (key && scanHistoryRecordKey(item) === key) {
          replaced = true;
          return replacement;
        }
        return item;
      });
      return replaced ? next : [replacement].concat(next);
    };
    state.scanHistoryRecords = sortScanHistoryRecords(mergeScanHistoryRecords(replace(state.scanHistoryRecords || []))).slice(0, 20);
    state.scanStreamRecords = mergeScanStreamRecords(replace(state.scanStreamRecords || []));
    const historyBody = $('#scanHistoryRows');
    if (historyBody) {
      renderScanHistoryRecords(state.scanHistoryRecords, scanHistorySummary(state.scanHistoryRecords, {}));
    }
    renderScanStream(state.scanStreamRecords);
  }

  function isBarcodeScanRecentlyLocked(scan = {}, ttlMs = 3000) {
    const key = barcodeScanKey(scan);
    if (!key) return false;
    return suppressTimedKey(state.barcodeScanLocks, key, ttlMs);
  }

  function validPartText(value) {
    return /^[A-Z0-9][A-Z0-9._/-]{2,39}$/.test(normalizePartText(value));
  }

  function parseRawScanText(rawScan) {
    const raw = String(rawScan || '').trim();
    const parser = window && window.DakshScanParser ? window.DakshScanParser : null;
    const parsed = parser ? parser.parseScanValue(raw) : null;
    if (parsed && ['UPI', 'HERO_SKU_LABEL'].includes(parsed.type) && parsed.partNumber) {
      return {
        upiId: normalizePartText(parsed.upiId || ''),
        partNumber: normalizePartText(parsed.partNumber),
        qty: parsed.quantity || 1,
        qtyProvided: Boolean(parsed.rawQuantity),
        mrp: undefined,
        mrpProvided: false,
        rawScan: raw
      };
    }
    const data = {};
    try {
      const structured = JSON.parse(raw);
      if (structured && typeof structured === 'object' && !Array.isArray(structured)) {
        Object.entries(structured).forEach(([key, value]) => {
          data[String(key).toLowerCase().replace(/[^a-z0-9]/g, '')] = value;
        });
      }
    } catch (_) { /* Non-JSON scans are handled below. */ }
    try {
      const params = new URLSearchParams(raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : raw.replace(/[|;]/g, '&'));
      params.forEach((value, key) => {
        data[key.toLowerCase().replace(/[^a-z0-9]/g, '')] = value;
      });
    } catch (error) {
      raw.split(/[|,;\n\r]+/).forEach((token) => {
        const splitAt = token.search(/[:=]/);
        if (splitAt <= 0) return;
        data[token.slice(0, splitAt).toLowerCase().replace(/[^a-z0-9]/g, '')] = token.slice(splitAt + 1).trim();
      });
    }
    raw.split(/[|,;\n\r]+/).forEach((token) => {
      const splitAt = token.search(/[:=]/);
      if (splitAt <= 0) return;
      data[token.slice(0, splitAt).toLowerCase().replace(/[^a-z0-9]/g, '')] = token.slice(splitAt + 1).trim();
    });
    const firstRaw = (keys) => {
      for (const key of keys) {
        const value = data[key.toLowerCase()];
        if (value !== undefined && String(value).trim() !== '') return String(value).trim();
      }
      return '';
    };
    const kvMatch = raw.match(/(?:part\s*no|part|pn|sku)\s*[:=#-]?\s*([a-z0-9._/-]+)/i);
    const qtyMatch = raw.match(/(?:qty|quantity|q)\s*[:=]\s*([0-9][0-9,]*(?:\.[0-9]+)?)/i);
    const explicitQty = optionalScanNumber(firstRaw(['qty', 'quantity', 'q']) || (qtyMatch ? qtyMatch[1] : ''));
    const mrpMatch = raw.match(/(?:mrp|price)\s*[:=]\s*([0-9][0-9,]*(?:\.[0-9]+)?)/i);
    const explicitMrp = optionalScanNumber(firstRaw(['mrp', 'price']) || (mrpMatch ? mrpMatch[1] : ''));
    const parsedPart = firstRaw(['partno', 'partnumber', 'part', 'pn', 'sku', 'item', 'p']) || (kvMatch ? kvMatch[1] : '');
    const meta = {
      dealerCode: normalizePartText(firstRaw(['dealercode', 'dealer', 'dc'])),
      auditId: firstRaw(['auditid', 'audit', 'auditno', 'auditnumber']),
      binLocation: firstRaw(['bin', 'binlocation', 'location', 'rack']),
      scanType: normalizePartText(firstRaw(['type', 'scantype', 'movement'])),
      staffName: firstRaw(['staffname', 'staff', 'username', 'user', 'operator', 'scannedby']),
      upiId: normalizePartText(firstRaw(['upino', 'upi', 'upiid', 'serial', 'sequence']))
    };
    if (parsedPart) {
      const partNumber = normalizePartText(parsedPart);
      return {
        ...meta,
        partNumber: validPartText(partNumber) ? partNumber : '',
        qty: explicitQty,
        qtyProvided: explicitQty !== undefined,
        mrp: explicitMrp,
        mrpProvided: explicitMrp !== undefined,
        rawScan: raw
      };
    }
    const simple = normalizePartText(raw);
    return {
      ...meta,
      partNumber: validPartText(simple) ? simple : '',
      qty: undefined,
      qtyProvided: false,
      mrp: explicitMrp,
      mrpProvided: explicitMrp !== undefined,
      rawScan: raw
    };
  }

  function partMasterLookupKey(partNumber = '', dealerCode = currentDealerCode()) {
    return [cleanDealerCode(dealerCode || ''), normalizePartText(partNumber || '')].join('|');
  }

  function masterPartFromValidation(data = {}, fallbackPart = '') {
    const partNumber = normalizePartText(data.partNumber || fallbackPart);
    const mrp = optionalScanNumber(data.mrp);
    const dlc = optionalScanNumber(data.dlc);
    const moq = optionalScanNumber(data.moq);
    return {
      partNumber,
      part: partNumber,
      partName: data.partDescription || data.partName || '',
      partDescription: data.partDescription || data.partName || '',
      category: data.category || data.productCategory || '',
      productCategory: data.productCategory || data.category || '',
      mrp,
      dlc,
      moq,
      currentCatalogueMRP: mrp,
      currentCatalogueDLC: dlc,
      masterFound: true,
      masterMatch: true,
      isMasterMatched: true
    };
  }

  async function validatePartAgainstMaster(partNumber = '', dealerCode = currentDealerCode()) {
    const normalizedPart = normalizePartText(partNumber);
    if (!validPartText(normalizedPart)) {
      throw new Error('Invalid part number format');
    }
    const key = partMasterLookupKey(normalizedPart, dealerCode);
    if (!key) return null;
    if (state.partMasterLookupCache.has(key)) return state.partMasterLookupCache.get(key);
    if (state.partMasterLookupPromise.has(key)) return state.partMasterLookupPromise.get(key);
    const promise = api(`/api/mobile/validate-part?${new URLSearchParams({
      partNumber: normalizedPart,
      dealerCode: cleanDealerCode(dealerCode || currentDealerCode() || '')
    }).toString()}`, { timeoutMs: 15000 })
      .then((data) => {
        const master = data && data.found ? masterPartFromValidation(data, normalizedPart) : null;
        state.partMasterLookupCache.set(key, master);
        return master;
      })
      .catch((error) => {
        state.partMasterLookupCache.delete(key);
        throw error;
      })
      .finally(() => {
        state.partMasterLookupPromise.delete(key);
      });
    state.partMasterLookupPromise.set(key, promise);
    return promise;
  }

  function optionalScanNumber(value) {
    if (value === undefined || value === null || value === '') return undefined;
    const parsed = Number(String(value).replace(/,/g, '').trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  function normalizeScanPayload(payload) {
    if (payload.serverUrl && isLocalhostUrl(payload.serverUrl)) {
      throw new Error('Use automatic discovery, daksh.local, or the temporary pairing QR for mobile.');
    }
    payload = applyActiveAuditToPayload(payload);
    const rawScanValue = payload.rawScanString || payload.rawScan || payload.rawBarcode || payload.rawScanValue || payload.barcode || payload.barcodeValue || payload.scanValue || payload.scanText || '';
    const parsedRaw = parseRawScanText(rawScanValue);
    const timestamp = new Date().toISOString();
    const partNumber = normalizePartText(parsedRaw.partNumber || payload.partNumber || payload.partNo || payload.part || payload.sku || payload.itemCode || '');
    const scanType = String(payload.scanType || payload.action || payload.type || payload.movement || parsedRaw.scanType || 'INWARD').trim().toUpperCase();
    const dealerCode = String(payload.dealerCode || payload.dealer || parsedRaw.dealerCode || '').trim().toUpperCase();
    const upiId = extractUpiIdFromText(payload) || parsedRaw.upiId || '';
    const payloadMrp = optionalScanNumber(payload.mrp);
    const parsedMrp = optionalScanNumber(parsedRaw.mrp);
    const manualPayload = /\bmanual\b/i.test([payload.source, payload.scanMode, payload.entryMode].filter(Boolean).join(' '));
    const mrpProvided = parsedRaw.mrpProvided === true || payload.mrpProvided === true || payload.mrpProvided === 'true' || (manualPayload && payloadMrp !== undefined);
    const payloadDlc = optionalScanNumber(payload.dlc);
    const dlcProvided = payload.dlcProvided === true || payload.dlcProvided === 'true' || (manualPayload && payloadDlc !== undefined);
    const payloadQty = optionalScanNumber(payload.qty);
    const payloadQuantity = optionalScanNumber(payload.quantity);
    const parsedQty = parsedRaw.qtyProvided ? optionalScanNumber(parsedRaw.qty) : undefined;
    const finalQty = parsedQty !== undefined
      ? parsedQty
      : payloadQty !== undefined
        ? payloadQty
        : payloadQuantity !== undefined
          ? payloadQuantity
          : 1;
    const normalized = {
      ...payload,
      timestamp,
      partNumber,
      part: partNumber,
      scanType,
      type: scanType,
      dealerCode,
      dealerName: payload.dealerName || '',
      auditId: payload.auditId || parsedRaw.auditId || '',
      upiId,
      quantity: finalQty,
      qty: finalQty,
      binLocation: payload.binLocation || payload.bin || parsedRaw.binLocation || '',
      bin: payload.bin || payload.binLocation || parsedRaw.binLocation || '',
      rawScanString: rawScanValue || partNumber,
      rawScan: rawScanValue || partNumber,
      rawBarcode: payload.rawBarcode || rawScanValue || partNumber,
      rawScanValue: payload.rawScanValue || rawScanValue || partNumber,
      allowCrossBinDuplicate: Boolean(payload.allowCrossBinDuplicate),
      staffName: payload.staffName || parsedRaw.staffName || (state.user ? state.user.name || state.user.username : ''),
      userId: payload.userId || payload.loginId || (state.user ? state.user.id || state.user.username || '' : ''),
      loginId: payload.loginId || payload.userId || (state.user ? state.user.username || state.user.email || state.user.id || '' : ''),
      deviceId: payload.deviceId || ensureDeviceId()
    };
    if (mrpProvided && (parsedMrp !== undefined || payloadMrp !== undefined)) {
      normalized.mrp = parsedMrp !== undefined ? parsedMrp : payloadMrp;
      normalized.mrpProvided = true;
    } else {
      normalized.mrpProvided = false;
    }
    if (dlcProvided && payloadDlc !== undefined) {
      normalized.dlc = payloadDlc;
      normalized.dlcProvided = true;
    } else {
      normalized.dlcProvided = false;
    }
    normalized.syncKey = payload.syncKey || buildClientSyncKey(normalized);
    normalized.uniqueScanId = payload.uniqueScanId || normalized.syncKey;
    normalized.uniqueLocalId = payload.uniqueLocalId || payload.localId || payload.scanId || payload.uniqueScanId || normalized.uniqueScanId;
    return normalized;
  }

  function enqueueScan(payload, errorMessage = 'Saved locally. Sync will retry automatically.') {
    const normalized = normalizeScanPayload(payload);
    if (String(normalized.scanType || normalized.type || '').toUpperCase() === 'VERIFICATION') return normalized;
    const queue = getSyncQueue();
    const existingHistory = barcodeDuplicateRecord(normalized);
    if (existingHistory) {
      return { ...normalized, queueAdded: false, queueDuplicate: true, existingLocalScan: existingHistory };
    }
    const exists = queue.find((item) => item.syncKey === normalized.syncKey || barcodeScanKey(item) === barcodeScanKey(normalized) || (normalized.upiId && normalizePartText(item.upiId) === normalizePartText(normalized.upiId)));
    let queuedRecord = null;
    if (!exists) {
      const uniqueLocalId = normalized.uniqueLocalId || normalized.localId || normalized.scanId || normalized.uniqueScanId || `LOCAL-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      queuedRecord = {
        ...normalized,
        uniqueLocalId,
        localId: normalized.localId || uniqueLocalId,
        synced: false,
        isSynced: false,
        syncStatus: 'pending',
        localStatus: 'pending',
        retryCount: 0,
        syncError: errorMessage
      };
      queuedRecord.scanId = queuedRecord.scanId || queuedRecord.localId;
      queuedRecord.uniqueScanId = queuedRecord.uniqueScanId || queuedRecord.localId;
      queuedRecord.uniqueLocalId = queuedRecord.uniqueLocalId || queuedRecord.localId;
      queue.push(queuedRecord);
      saveSyncQueue(queue);
    } else {
      return { ...normalized, queueAdded: false, queueDuplicate: true, existingLocalScan: exists };
    }
    addSyncLog({
      partNumber: normalized.partNumber,
      upiId: normalized.upiId,
      dealer: normalized.dealerCode,
      status: 'pending',
      errorMessage
    });
    return { ...queuedRecord, queueAdded: true, queueDuplicate: false };
  }

  function schedulePendingSync(delay = 120) {
    clearTimeout(state.barcodeSyncTimer);
    state.barcodeSyncTimer = setTimeout(() => {
      if (document.hidden) return;
      syncPendingQueue({ checkHealth: false, silent: true, includeFailed: false })
        .then((result) => {
          if (result && result.skipped && syncCounts().pending) schedulePendingSync(700);
        })
        .catch((error) => addConnectionLog(`Background sync skipped: ${error.message}`, 'warning'));
    }, delay);
  }

  async function checkServerBarcodeDuplicate(scan = {}) {
    const decision = smartBinScanDecision(scan);
    const key = [
      barcodeScanKey(scan) || clean(scan.syncKey || scan.localId || ''),
      decision,
      cleanDealerCode(scan.binLocation || scan.bin || '')
    ].filter(Boolean).join('|');
    if (!key) return null;
    if (state.barcodeServerDuplicateChecks.has(key)) return state.barcodeServerDuplicateChecks.get(key);
    const allowSmartBinCrossBin = Boolean(
      scan.allowCrossBinDuplicate ||
      scan.smartBinAllowCrossBinDuplicate ||
      scan.smartBinIsSecondaryLocation ||
      smartBinDecisionAllowsNewBin(scan)
    );
    const duplicatePayload = {
      ...scan,
      allowCrossBinDuplicate: allowSmartBinCrossBin,
      smartBinAllowCrossBinDuplicate: allowSmartBinCrossBin,
      smartBinIsSecondaryLocation: Boolean(scan.smartBinIsSecondaryLocation || smartBinDecisionAllowsNewBin(scan)),
      smartBinDecision: decision
    };
    const promise = api('/api/scans/duplicate-check', {
      method: 'POST',
      body: duplicatePayload
    }).then((data) => (data && data.duplicate ? data : null))
      .catch((error) => {
        addConnectionLog(`Duplicate check skipped: ${error.message}`, 'warning');
        return null;
      })
      .finally(() => {
        setTimeout(() => state.barcodeServerDuplicateChecks.delete(key), 3000);
      });
    state.barcodeServerDuplicateChecks.set(key, promise);
    return promise;
  }

  function handleBarcodeDuplicate(scan = {}, duplicate = {}) {
    const existing = duplicate.scan || duplicate.existing || duplicate;
    const duplicateRow = normalizeQueuedHistoryScan({
      ...scan,
      ...existing,
      localId: scan.localId || existing.localId,
      syncKey: scan.syncKey || existing.syncKey,
      uniqueScanId: scan.uniqueScanId || scan.localId || existing.uniqueScanId,
      scanId: scan.scanId || scan.localId || existing.scanId,
      timestamp: scan.timestamp || existing.timestamp || new Date().toISOString(),
      syncStatus: 'duplicate',
      localStatus: 'duplicate',
      scanStatus: 'DUPLICATE_BLOCKED',
      syncError: duplicate.message || barcodeDuplicateMessage(existing || scan)
    });
    removeQueuedBarcodeScan(scan);
    replaceVisibleBarcodeScan(scan, duplicateRow);
    const message = barcodeDuplicateMessage(existing && (existing.partNumber || existing.part || existing.binLocation || existing.bin) ? existing : scan);
    addSyncLog({
      partNumber: scan.partNumber || existing.partNumber || existing.part,
      upiId: scan.upiId || existing.upiId || existing.upiNo,
      dealer: scan.dealerCode || existing.dealerCode,
      status: 'duplicate',
      errorMessage: message
    });
    if (!lockBarcodeDuplicateNotice(scan, 3000)) {
      playScanTone('duplicate');
      toast(message, 'error');
    }
    setLivePill('barcodeReadyStatus', 'Duplicate - Not Added', false);
    updateSyncBadges();
  }

  async function syncBarcodeScanAfterDuplicateCheck(scan = {}) {
    const duplicate = await checkServerBarcodeDuplicate(scan);
    if (duplicate && duplicate.duplicate) {
      handleBarcodeDuplicate(scan, duplicate);
      return duplicate;
    }
    return syncPendingQueue({ checkHealth: false, silent: true, includeFailed: true });
  }

  function syncCounts() {
    const queue = getSyncQueue().filter((item) => String(item.scanType || item.type || '').toUpperCase() !== 'VERIFICATION');
    return {
      pending: queue.filter((item) => item.localStatus === 'pending' || !item.localStatus).length,
      failed: queue.filter((item) => item.localStatus === 'failed').length,
      total: queue.length
    };
  }

  function setAutoSyncState() {
    localStorage.setItem(AUTO_SYNC_KEY, 'true');
    ['autoSyncToggle', 'homeAutoSyncToggle', 'syncCenterAutoToggle'].forEach((id) => {
      const node = $(`#${id}`);
      if (node) {
        node.checked = true;
        node.disabled = true;
      }
    });
    setLivePill('syncCenterAutoState', 'Auto ON', true);
    setHeaderSyncStatus('Synced', true);
    if (state.autoSyncTimer) {
      clearInterval(state.autoSyncTimer);
      state.autoSyncTimer = null;
    }
    state.autoSyncTimer = setInterval(() => {
      if (document.hidden) return;
      const counts = syncCounts();
      if (!counts.pending && !counts.failed) return;
      syncPendingQueue({ silent: true, includeFailed: true }).catch(console.warn);
    }, 60000);
  }

  function updateSyncBadges(status = {}) {
    if (hasConnectionStatus(status)) {
      state.lastSyncStatus = { ...state.lastSyncStatus, ...status };
    }
    const connectionStatus = hasConnectionStatus(status) ? state.lastSyncStatus : state.lastSyncStatus;
    if (connectionStatus.serverUrl || connectionStatus.ip) applyServerInfo(connectionStatus);
    const counts = syncCounts();
    const serverReportedNoSync = hasConnectionStatus(status) && (status.hasSyncData === false || connectionStatus.hasSyncData === false);
    const reportedLastSync = status.completedAt || status.lastSync || status.lastSyncTime || status.lastSuccessfulSyncAt || connectionStatus.lastSync || connectionStatus.lastSyncTime || connectionStatus.lastSuccessfulSyncAt;
    const lastSync = rememberLastSyncTime(reportedLastSync) || (serverReportedNoSync ? '' : normalizeLastSyncValue(storageGet(scopedStorageKey(LAST_SYNC_KEY))));
    storageSet(AUTO_SYNC_KEY, 'true');
    const serverStatusText = String(connectionStatus.server || connectionStatus.serverStatus || '').toLowerCase();
    const databaseStatusText = String(connectionStatus.db || connectionStatus.databaseStatus || connectionStatus.postgresStatus || '').toLowerCase();
    const serverKnown = Boolean(serverStatusText);
    const databaseKnown = Boolean(databaseStatusText);
    const serverOnline = serverKnown ? serverStatusText === 'online' : null;
    const databaseOnline = databaseKnown ? databaseStatusText === 'connected' || databaseStatusText === 'online' : null;
    const connectedDevices = Number(status.connectedDevices ?? connectionStatus.connectedDevices ?? state.activeDeviceCount ?? 0);
    const totalSynced = Number(status.totalSynced ?? connectionStatus.totalSynced ?? $('#syncTotal')?.textContent ?? 0);
    state.activeDeviceCount = connectedDevices;
    const offlineDevices = Number(status.offlineDevices ?? connectionStatus.offlineDevices ?? 0);

    const connectionOk = (!serverKnown || serverOnline) && (!databaseKnown || databaseOnline);
    const syncDetail = connectionOk ? (counts.total ? 'Pending' : 'Synced') : 'Failed';
    const syncOk = connectionOk && !counts.total;
    if (serverKnown) setStatusPill('topServerStatus', serverOnline ? 'Server: Connected' : 'Server: Offline', serverOnline ? 'green' : 'red');
    if (serverKnown && databaseKnown) setDashboardSyncStatus(syncDetail, syncOk);
    setHeaderDeviceStatus(connectedDevices);
    setHeaderSyncStatus(syncDetail, syncOk);
    setStatusPill('topPendingStatus', `Pending: ${counts.total}`, counts.total ? 'orange' : 'green');
    setDashboardKpiValue('dashConnectedScanners', wholeNumber(connectedDevices));
    setDashboardKpiValue('dashOfflineDevices', wholeNumber(offlineDevices));
    if (serverKnown) setLivePill('syncServerStatus', serverOnline ? 'Connected' : 'Offline', serverOnline);
    if (databaseKnown) setLivePill('syncDatabaseStatus', databaseOnline ? 'Connected' : 'Offline', databaseOnline);
    setLivePill('syncCenterAutoState', 'Auto ON', true);
    setText('syncActiveDatabase', connectionStatus.activeDatabase || 'Unknown');
    setStatusPill('syncDatabaseProvider', connectionStatus.databaseProvider || 'postgresql', 'green');
    setStatusPill('syncDatabaseUrl', connectionStatus.activeDatabaseUrl ? 'Configured' : 'Missing', connectionStatus.activeDatabaseUrl ? 'green' : 'red');
    setText('syncCurrentLanIp', connectionStatus.currentLanIp || connectionStatus.lanIp || connectionStatus.ip || '-');
    setStatusPill('syncDatabaseServiceStatus', databaseOnline ? 'Connected' : 'Offline', databaseOnline ? 'green' : 'red');
    setText('syncDatabasePending', counts.total);

    setText('homeLastSync', lastSync ? dashboardScanTime(lastSync) : 'Never');
    setText('homePendingSync', counts.total);
    setText('homeFailedSync', counts.failed);
    setDashboardKpiValue('dashboardPendingKpi', wholeNumber(counts.total));
    setDashboardKpiValue('auditPending', wholeNumber(counts.total));
    setDashboardKpiValue('auditFailed', wholeNumber(counts.failed));
    setDashboardKpiValue('auditConnectedScanners', wholeNumber(connectedDevices));
    setDashboardKpiValue('auditOfflineDevices', wholeNumber(offlineDevices));
    updateDashboardHealth({
      ...connectionStatus,
      connectedDevices,
      pending: counts.total,
      failed: counts.failed
    });
    setText('syncCenterLastSync', lastSync ? dateTime(lastSync) : 'Never');
    setText('syncCenterTotalSynced', totalSynced);
    setText('syncCenterPending', counts.total);
    setText('syncCenterFailed', counts.failed);
    setText('syncCenterDevices', connectedDevices);
    setText('syncPending', counts.total);
    setText('syncFailed', counts.failed);
    setText('syncLast', lastSync ? dateTime(lastSync) : 'Never');
  }

  async function loadSyncStatus() {
    let healthData = null;
    try {
      healthData = await loadHealth();
      const data = await api('/api/sync/status');
      setText('syncTotal', data.insertedCount ?? data.syncedCount ?? data.totalSynced ?? 0);
      updateSyncBadges(data);
      return data;
    } catch (error) {
      if (healthData) {
        updateSyncBadges(healthData);
        return healthData;
      }
      try {
        const data = await loadHealth();
        updateSyncBadges(data);
        return data;
      } catch (healthError) {
        updateSyncBadges({ serverStatus: 'offline', databaseStatus: 'offline', db: 'disconnected' });
      }
      return null;
    }
  }

  function renderSyncQueue() {
    const queue = getSyncQueue();
    const body = $('#pendingSyncRows');
    if (body) {
      body.innerHTML = queue.map((item) => `
        <tr>
          <td>${escapeHtml(dateTime(item.timestamp))}</td>
          <td>${partLink(item.partNumber || item.part)}</td>
          <td>${escapeHtml(item.upiId)}</td>
          <td>${escapeHtml(item.dealerCode)}</td>
          <td>${escapeHtml(item.scanType || item.type)}</td>
          <td class="raw-cell" title="${escapeHtml(item.syncKey)}">${escapeHtml(item.syncKey)}</td>
          <td>${escapeHtml(item.localStatus === 'failed' ? 'Failed' : 'Pending')}</td>
        </tr>
      `).join('');
    }
    updateSyncBadges();
  }

  function renderSyncLog() {
    const body = $('#syncLogRows');
    if (!body) return;
    body.innerHTML = getSyncLog().map((log) => `
      <tr>
        <td>${escapeHtml(dateTime(log.time))}</td>
        <td>${partLink(log.partNumber)}</td>
        <td>${escapeHtml(log.upiId)}</td>
        <td>${escapeHtml(log.dealer)}</td>
        <td>${escapeHtml(log.status)}</td>
        <td>${escapeHtml(log.errorMessage)}</td>
      </tr>
    `).join('');
  }

  function renderSyncApiResponse(data) {
    if (!data) return;
    state.lastSyncResponse = data;
    setText('syncDebugInserted', data.insertedCount ?? data.syncedCount ?? 0);
    setText('syncDebugDuplicates', data.duplicateCount ?? data.duplicates ?? 0);
    setText('syncDebugFailed', data.failedCount ?? data.failed ?? 0);
    setText('syncDebugVerified', data.verifiedInsertedCount ?? data.insertedRecords?.length ?? 0);
    const viewer = $('#syncApiResponseViewer');
    if (viewer) viewer.textContent = JSON.stringify(data, null, 2);
  }

  async function refreshAfterSync(payload = {}) {
    renderSyncApiResponse(payload);
    markReportsStale('sync completed');
    const scans = Array.isArray(payload.insertedRecords) ? payload.insertedRecords : [];
    scans.slice(-20).forEach((scan) => handleNewScan(scan).catch(() => undefined));
    const jobs = [loadSyncStatus(), loadDevices()];
    queueDashboardRefresh(300);
    if ($('#scan')?.classList.contains('active')) jobs.push(loadScanHistory());
    await Promise.all(jobs);
  }

  function queueReconciliationRefresh(reason = 'realtime scan') {
    if (!state.reconLoaded) return;
    clearTimeout(state.reconRefreshTimer);
    state.reconRefreshTimer = setTimeout(() => {
      loadReconciliation({ silent: true }).catch((error) => {
        addConnectionLog(`Reconciliation refresh skipped after ${reason}: ${error.message}`, 'warning');
      });
    }, 900);
  }

  function queueRealtimeReportRefresh(reason = 'realtime scan') {
    queueReconciliationRefresh(reason);
    markReportsStale(reason);
  }

  function markReportsStale(reason = 'scan update', options = {}) {
    localStorage.removeItem('dakshReportPreviewCache');
    state.reportCache.clear();
    state.dashboardProductGroupCache.clear();
    state.dashboardProductGroupLoadedAt = 0;
    if (!state.reportHasRun || !activeReportType()) return;
    clearTimeout(state.reportRealtimeTimer);
    const message = $('#reportMessage');
    const reportType = activeReportType();
    if (options.autoRefresh === false) {
      if (message) {
        message.className = 'form-message warning';
        message.textContent = `Report data changed after ${reason}. Click Refresh Now when ready.`;
      }
      return;
    }
    if (state.auditPackInProgress || HEAVY_REPORT_TYPES.has(reportType)) {
      if (message) {
        message.className = 'form-message warning';
        message.textContent = `Report data changed after ${reason}. Click Refresh Now when ready.`;
      }
      return;
    }
    state.reportRealtimeTimer = setTimeout(() => {
      if (!$('#reports')?.classList.contains('active') || state.reportLoading) return;
      if (message) {
        message.className = 'form-message warning';
        message.textContent = `Report data changed after ${reason}. Refreshing automatically...`;
      }
      loadReport({ forceRefresh: true }).catch((error) => toast(error.message, 'error'));
    }, 2500);
  }

  async function loadLatestSyncDebug() {
    const data = await api('/api/sync/debug/latest');
    renderSyncApiResponse(data);
    return data;
  }

  function statusCell(item) {
    const syncStatus = normalizedDisplaySyncStatus(item);
    if (syncStatus) return syncStatusBadge(syncStatus);
    const warnings = (item.warnings || []).map((warning) => /unknown part saved from sync|part does not exist|part not found in master|not found in master/i.test(warning) ? 'Invalid part number - not found in master catalogue' : warning);
    if (warnings.length) return `<span class="status-warn">${escapeHtml(Array.from(new Set(warnings)).join(', '))}</span>`;
    if (item.isMasterMatched === false) return '<span class="status-warn">Invalid part number - not found in master catalogue</span>';
    return `<span class="status-ok">${item.synced ? 'Synced' : 'OK'}</span>`;
  }

  function normalizedDisplaySyncStatus(item = {}) {
    const explicit = String(item.syncStatus || '').trim().toLowerCase();
    if (['synced', 'pending', 'failed', 'rejected', 'duplicate'].includes(explicit)) return explicit;
    if (item.synced === true || item.isSynced === true || String(item.deviceId || '').toUpperCase().startsWith('WEB-')) return 'synced';
    return explicit || '';
  }

  function syncStatusBadge(status) {
    const normalized = String(status || '').trim().toLowerCase();
    const label = normalized ? normalized.charAt(0).toUpperCase() + normalized.slice(1) : '';
    return `<span class="sync-status-badge ${escapeHtml(normalized)}">${escapeHtml(label)}</span>`;
  }

  function tablePrefs(storageKey) {
    try {
      return JSON.parse(localStorage.getItem(storageKey) || '{}');
    } catch (error) {
      return {};
    }
  }

  function saveTablePrefs(storageKey, prefs) {
    localStorage.setItem(storageKey, JSON.stringify({ ...tablePrefs(storageKey), ...prefs }));
  }

  function tableColumnKey(th, index) {
    if (th.querySelector('input[type="checkbox"]')) return 'select';
    const text = String(th.textContent || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    return th.dataset.colKey || text || `col-${index}`;
  }

  function tableDefaultColumnWidth(table, key) {
    if (table.id === 'dealerStockReviewTable') return ({
      'excel-row': 110, 'dealer-code': 150, 'part-number': 300, description: 220,
      'dms-qty': 110,
      dlc: 105, mrp: 105, status: 320
    })[key] || 130;
    if (table.id === 'reconciliationReportTable') return ({
      'part-number': 180, description: 250, category: 140, 'dms-qty': 110,
      'scanned-qty': 120, 'variance-qty': 120, status: 120, mrp: 120,
      'dlc-dlp': 130, 'dms-stock-value': 150, 'scanned-value': 150,
      'bin-location': 140, movement: 130, 'fast-slow-dead': 150
    })[key] || 130;
    const dashboardStreamWidths = {
      time: 160,
      'part-number': 150,
      description: 260,
      qty: 70,
      mrp: 100,
      'bin-location': 120,
      'entry-source': 190,
      'device-id': 220,
      status: 120
    };
    const productSummaryWidths = {
      'product-group': 220,
      'product-sub-group': 230,
      'total-scans': 110,
      'total-quantity': 120,
      'unique-parts': 110,
      'total-mrp-value': 150,
      'total-dlc-value': 150
    };
    const scanHistoryWidths = {
      select: 44,
      time: 160,
      'part-number': 150,
      'part-description': 240,
      'product-category': 170,
      mrp: 100,
      dlc: 100,
      'product-group': 150,
      model: 120,
      year: 90,
      qty: 70,
      'total-qty': 90,
      type: 110,
      bin: 110,
      dealer: 190,
      device: 220,
      status: 120,
      action: 150
    };
    if (table.classList.contains('dashboard-stream-table')) return dashboardStreamWidths[key] || 130;
    if (table.classList.contains('product-group-summary-table')) return productSummaryWidths[key] || 130;
    if (table.classList.contains('scan-history-table')) return scanHistoryWidths[key] || 130;
    if (key === 'select') return 44;
    return 130;
  }

  function tableColumnMinWidth(key) {
    if (key === 'select') return 44;
    if (key === 'bin' || key === 'bin-location') return 120;
    if (key === 'part-number') return 125;
    if (key === 'part-description') return 150;
    return 70;
  }

  function scanHistoryLayoutStorageKey() {
    const user = state.user || readStoredJson('dakshUser') || {};
    const identity = String(user.id || user.username || user.email || user.name || 'user').trim().toLowerCase();
    return `daksh_table_scan_history:${encodeURIComponent(identity)}${isBarcodeWorkspaceActive() ? ':barcode' : ''}`;
  }

  function applyTableColumnOrder(table, order) {
    const headRow = table.tHead && table.tHead.rows[0];
    if (!headRow || !order || !order.length) return;
    const orderSignature = order.join('|');
    const headers = Array.from(headRow.children);
    const byKey = new Map(headers.map((th) => [th.dataset.colKey, th]));
    const orderedHeaders = order.map((key) => byKey.get(key)).filter(Boolean).concat(headers.filter((th) => !order.includes(th.dataset.colKey)));
    orderedHeaders.forEach((th) => headRow.appendChild(th));
    const currentIndexes = headers.map((th) => Number(th.dataset.originalIndex));
    const orderedIndexes = orderedHeaders.map((th) => Number(th.dataset.originalIndex));
    Array.from(table.tBodies || []).forEach((tbody) => {
      Array.from(tbody.rows || []).forEach((row) => {
        if (row.dataset.columnOrder === orderSignature) return;
        const cells = Array.from(row.children);
        if (cells.length !== headers.length) return;
        const sourceIndexes = row.dataset.columnOrder ? currentIndexes : headers.map((th) => Number(th.dataset.originalIndex)).sort((a, b) => a - b);
        orderedIndexes.map((index) => cells[sourceIndexes.indexOf(index)]).filter(Boolean).forEach((cell) => row.appendChild(cell));
        row.dataset.columnOrder = orderSignature;
      });
    });
  }

  function resetEnhancedTableLayout(table, storageKey) {
    if (!table || !table.tHead || !table.tHead.rows.length) return;
    localStorage.removeItem(storageKey);
    const headRow = table.tHead.rows[0];
    const headers = Array.from(headRow.children);
    const orderedHeaders = headers.slice().sort((a, b) => Number(a.dataset.originalIndex || 0) - Number(b.dataset.originalIndex || 0));
    const currentHeaders = headers.slice();
    Array.from(table.tBodies || []).forEach((tbody) => {
      Array.from(tbody.rows || []).forEach((row) => {
        const cells = Array.from(row.children);
        if (cells.length !== currentHeaders.length) return;
        orderedHeaders
          .map((th) => cells[currentHeaders.indexOf(th)])
          .filter(Boolean)
          .forEach((cell) => row.appendChild(cell));
        delete row.dataset.columnOrder;
      });
    });
    orderedHeaders.forEach((th) => {
      th.style.width = '';
      headRow.appendChild(th);
    });
    const colgroup = table.querySelector('colgroup');
    if (colgroup) colgroup.remove();
    enhanceDataTable(table, storageKey);
  }

  function enhanceDataTable(table, storageKey) {
    if (!table || !table.tHead || !table.tHead.rows.length) return;
    table.dataset.preferenceKey = storageKey;
    const prefs = tablePrefs(storageKey);
    table.classList.add('resizable-data-table');
    table.style.tableLayout = 'fixed';
    table.style.borderCollapse = 'collapse';
    const wrap = table.closest('.table-wrap');
    if (wrap) wrap.classList.add('resizable-table-wrap');
    const headRow = table.tHead.rows[0];
    Array.from(headRow.children).forEach((th, index) => {
      if (!th.dataset.originalIndex) th.dataset.originalIndex = String(index);
      th.dataset.colKey = tableColumnKey(th, index);
    });
    applyTableColumnOrder(table, prefs.columnOrder || []);
    const headers = Array.from(headRow.children);
    let colgroup = table.querySelector('colgroup');
    if (!colgroup) {
      colgroup = document.createElement('colgroup');
      table.insertBefore(colgroup, table.firstChild);
    }
    const widths = headers.map((th) => {
      const key = th.dataset.colKey;
      if (key === 'select') return 44;
      return Math.max(tableColumnMinWidth(key), Number((prefs.columnWidths || {})[key]) || tableDefaultColumnWidth(table, key));
    });
    colgroup.innerHTML = headers.map((th, index) => {
      const key = th.dataset.colKey;
      const minWidth = tableColumnMinWidth(key);
      return `<col data-col-key="${escapeHtml(key)}" style="width:${Math.round(widths[index])}px;min-width:${minWidth}px">`;
    }).join('');
    headers.forEach((th, index) => {
      th.draggable = th.dataset.colKey !== 'select';
      th.style.width = `${Math.round(widths[index])}px`;
      th.style.minWidth = `${tableColumnMinWidth(th.dataset.colKey)}px`;
      if (!th.querySelector('.column-resizer')) {
        th.insertAdjacentHTML('beforeend', '<span class="column-resizer" role="separator" aria-label="Resize column"></span>');
      }
    });
    table.style.minWidth = `${widths.reduce((sum, width) => sum + width, 0)}px`;
    table.style.width = '100%';
    if (table.dataset.enhancedTable === 'true') return;
    table.dataset.enhancedTable = 'true';
    table.tHead.addEventListener('pointerdown', (event) => {
      const grip = event.target.closest('.column-resizer');
      if (!grip) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();
      const th = grip.closest('th');
      const key = th.dataset.colKey;
      if (key === 'select') return;
      const col = table.querySelector(`col[data-col-key="${CSS.escape(key)}"]`);
      const startX = event.clientX;
      const startWidth = th.getBoundingClientRect().width;
      const onMove = (moveEvent) => {
        const width = Math.max(tableColumnMinWidth(key), startWidth + moveEvent.clientX - startX);
        th.style.width = `${Math.round(width)}px`;
        if (col) col.style.width = `${Math.round(width)}px`;
        const total = Array.from(table.querySelectorAll('col')).reduce((sum, item) => sum + (Number.parseFloat(item.style.width) || 120), 0);
        table.style.minWidth = `${Math.round(total)}px`;
      };
      const onUp = (upEvent) => {
        const width = Math.max(tableColumnMinWidth(key), startWidth + upEvent.clientX - startX);
        const activeStorageKey = table.dataset.preferenceKey || storageKey;
        const columnWidths = { ...(tablePrefs(activeStorageKey).columnWidths || {}) };
        columnWidths[key] = Math.round(width);
        saveTablePrefs(activeStorageKey, { columnWidths });
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
      };
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
    });
    table.tHead.addEventListener('dragstart', (event) => {
      if (event.target.closest('.column-resizer')) {
        event.preventDefault();
        return;
      }
      const th = event.target.closest('th[data-col-key]');
      if (!th) return;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', th.dataset.colKey);
      th.classList.add('dragging');
    });
    table.tHead.addEventListener('dragover', (event) => {
      const target = event.target.closest('th[data-col-key]');
      if (!target) return;
      event.preventDefault();
      Array.from(table.tHead.querySelectorAll('th.drag-over')).forEach((th) => th.classList.remove('drag-over'));
      target.classList.add('drag-over');
    });
    table.tHead.addEventListener('drop', (event) => {
      const target = event.target.closest('th[data-col-key]');
      const sourceKey = event.dataTransfer.getData('text/plain');
      if (!target || !sourceKey || sourceKey === target.dataset.colKey) return;
      event.preventDefault();
      const current = Array.from(table.tHead.rows[0].children).map((th) => th.dataset.colKey);
      const next = current.filter((key) => key !== sourceKey);
      const targetIndex = next.indexOf(target.dataset.colKey);
      const afterTarget = event.clientX > target.getBoundingClientRect().left + target.getBoundingClientRect().width / 2;
      next.splice(targetIndex + (afterTarget ? 1 : 0), 0, sourceKey);
      saveTablePrefs(table.dataset.preferenceKey || storageKey, { columnOrder: next });
      applyTableColumnOrder(table, next);
      enhanceDataTable(table, storageKey);
    });
    table.tHead.addEventListener('dragend', () => {
      Array.from(table.querySelectorAll('th.dragging')).forEach((th) => th.classList.remove('dragging'));
      Array.from(table.querySelectorAll('th.drag-over')).forEach((th) => th.classList.remove('drag-over'));
    });
  }

  function enhanceCoreTables() {
    enhanceDataTable($('#streamRows')?.closest('table'), 'daksh_table_realtime_stream');
    enhanceDataTable($('#productGroupSummaryRows')?.closest('table'), 'daksh_table_product_group_summary');
    const scanHistoryTable = $('#scanHistoryRows')?.closest('table');
    enhanceDataTable(scanHistoryTable, scanHistoryLayoutStorageKey());
    initScanHistorySorting(scanHistoryTable);
    enhanceDataTable($('#localPartHistoryTable'), 'daksh_table_local_part_history');
    enhanceDataTable($('#reconciliationReportTable'), 'daksh_table_reconciliation_report');
    enhanceDataTable($('#scanModificationHistoryRows')?.closest('table'), 'daksh_table_scan_modification_history');
  }

  function setUserChrome() {
    if (!state.token) {
      bootWarn('setUserChrome missing token; redirecting to login', {
        path: window.location.pathname
      });
      navigateTo('/', { replace: true });
      return false;
    }
    bootLog('setUserChrome start', {
      userPresent: Boolean(state.user),
      role: state.user && state.user.role,
      login: userLoginName()
    });
    const roleName = roleDisplayName(state.user && state.user.role);
    const role = normalizeUiRole(state.user && state.user.role);
    const isAdmin = ['admin', 'super_admin'].includes(role);
    const isSuperAdmin = role === 'super_admin';
    const limitedRole = ['audit_user', 'mobile_user'].includes(role);
    const canViewReports = state.user?.permissions?.canViewReports !== false;
    const loginName = userLoginName();
    // Sensitive upload controls start hidden for non-Super-Admin accounts.
    // applyEffectiveAccess reveals them only after the backend confirms both
    // Show and View, avoiding a visible control during access-check delays.
    if (!isSuperAdmin) {
      ['#excelStockUploadTab', '#excelStockUploadPanel'].forEach(selector => $$(selector).forEach(node => {
        node.classList.add('hidden', 'access-control-hidden'); node.hidden = true;
      }));
    }
    setText('userRoleLabel', roleName);
    setText('userBadge', loginName);
    setText('userDropdownLogin', loginName);
    setText('userDropdownRole', roleName);
    document.body.classList.toggle('restricted-role', limitedRole);
    document.body.classList.toggle('role-admin', role === 'admin');
    const masterLink = $('.side-link[data-view="master"]');
    if (masterLink) masterLink.querySelector('span').textContent = limitedRole ? 'Part Search' : 'Master Data';
    if (limitedRole) {
      $$('.master-tab').forEach((node) => {
        const partMaster = node.dataset.masterTab === 'partMasterTab';
        node.classList.toggle('hidden', !partMaster);
        node.classList.toggle('active', partMaster);
        node.setAttribute('aria-selected', String(partMaster));
      });
      $$('.master-tab-panel').forEach((node) => {
        const partMaster = node.id === 'partMasterTab';
        node.hidden = !partMaster;
        node.classList.toggle('hidden', !partMaster);
        node.classList.toggle('active', partMaster);
      });
      const partHeading = $('#partMasterHeading');
      if (partHeading) partHeading.textContent = 'Part Search';
      const partSubheading = $('#partMasterSubheading');
      if (partSubheading) partSubheading.textContent = 'Search the part catalogue for your assigned dealer.';
    }
    const binSequenceTabButton = $('.bin-transfer-tab[data-bin-transfer-tab="binSequenceTab"]');
    if (binSequenceTabButton) binSequenceTabButton.classList.toggle('hidden', limitedRole);
    $$('.admin-only').forEach((node) => node.classList.toggle('hidden', !isAdmin));
    $$('.super-admin-only').forEach((node) => node.classList.toggle('hidden', !isSuperAdmin));
    const operationalViews = new Set(['dashboard', 'scan', 'binTransfer', 'reports', 'master']);
    $$('.side-link').forEach((node) => {
      node.classList.toggle('hidden', limitedRole && !operationalViews.has(node.dataset.view));
      if (node.dataset.view === 'reports') node.classList.toggle('hidden', !canViewReports);
    });
    const reportTypeSelect = $('#reportTypeSelect');
    if (reportTypeSelect) {
      Array.from(reportTypeSelect.options).forEach((option) => {
        if (!option.value) return;
        option.hidden = role === 'mobile_user';
        option.disabled = role === 'mobile_user';
      });
      if (role === 'mobile_user' && reportTypeSelect.value) {
        reportTypeSelect.value = '';
      }
    }
    ['#reportExcel', '#reportPdf', '#reportPrint', '#downloadCompleteAuditPackBtn'].forEach((selector) => {
      const node = $(selector);
      if (node) node.classList.toggle('hidden', role === 'mobile_user');
    });
    updateSystemSubline();
    const manualStaff = $('#manualStaff');
    if (manualStaff) manualStaff.value = state.user ? state.user.name || state.user.username || '' : '';
    syncLocalPartFormIdentity();
    loadLocalPartCategories();
    const barcodeDeviceId = $('#barcodeDeviceId');
    if (barcodeDeviceId) barcodeDeviceId.value = ensureDeviceId();
    const allowUnknownToggle = $('#allowUnknownToggle');
    if (allowUnknownToggle) allowUnknownToggle.checked = storageGet('dakshAllowUnknown') === 'true';
    bootLog('setUserChrome complete', {
      userBadgePresent: Boolean($('#userBadge')),
      adminOnlyCount: $$('.admin-only').length
    });
    return true;
  }

  async function validateSession() {
    if (!state.token) {
      bootWarn('validateSession missing token; redirecting to login', {
        path: window.location.pathname
      });
      navigateTo('/', { replace: true });
      return false;
    }
    try {
      bootLog('validateSession request start', {
        endpoint: '/api/auth/me',
        tokenPresent: true
      });
      const data = await api('/api/auth/me');
      state.user = data.user || state.user;
      state.assignedDealers = data.assignedDealers || data.activeDealers || state.assignedDealers || [];
      storageSet('dakshAssignedDealers', JSON.stringify(state.assignedDealers));
      if (isAdminUser()) {
        ensureActiveDealerSelection();
      } else {
        // A dealer selection from a previous account or older assignment must
        // never override the server's current assignment. Otherwise scoped
        // requests use that stale code and the API rejects dealer and report
        // requests before the assigned dealer can be selected in the UI.
        const assignedCodes = new Set(state.assignedDealers
          .map(dealer => cleanDealerCode(dealer.dealerCode || dealer.code || dealer.id || ''))
          .filter(Boolean));
        const requested = cleanDealerCode(data.activeDealerId || '');
        const current = cleanDealerCode(activeDealerId() || '');
        const selected = assignedCodes.has(requested)
          ? requested
          : assignedCodes.has(current)
            ? current
            : state.assignedDealers.length === 1
              ? cleanDealerCode(state.assignedDealers[0].dealerCode || state.assignedDealers[0].code || state.assignedDealers[0].id || '')
              : '';
        setActiveDealerId(selected, { persistAssigned: true });
      }
      storageSet('dakshUser', JSON.stringify(state.user));
      bootLog('validateSession success', {
        userPresent: Boolean(state.user),
        role: state.user && state.user.role,
        username: state.user && (state.user.username || state.user.email || state.user.name)
      });
      return true;
    } catch (error) {
      bootError('validateSession failed', errorDetails(error));
      if (error.status === 401 || error.status === 403) {
        navigateTo('/?sessionExpired=1', { replace: true });
        return false;
      }
      toast('Connection unavailable. Your session and entered data have been retained.', 'error');
      return Boolean(state.user);
    }
  }

  function dealerOptionsForControl(select, dealers) {
    const enabled = dealers.filter(dealer => dealer.active !== false && !isTestDealer(dealer));
    const setupSelector = ['dashboardDealerSelect', 'dashboardAuditDealerSelect'].includes(select.id);
    if (isAdminUser() && setupSelector) return enabled;
    // Audit Users must be able to choose their assigned dealer before its
    // first audit is opened; scan writes remain server-gated until active.
    if (normalizeUiRole(state.user?.role) === 'audit_user') return enabled;
    return enabled.filter(dealer => ['ACTIVE', 'IN_PROGRESS'].includes(
      normalizeAuditWorkflowStatus(dealer.auditStatus || dealer.status || 'NONE')
    ));
  }

  async function loadDealers(options = {}) {
    const force = options.force === true;
    if (state.dealersLoadPromise) {
      if (!force) return state.dealersLoadPromise;
      // A socket refresh can still contain the pre-save list. A forced refresh
      // after saving must issue a new read before resolving to its caller.
      await state.dealersLoadPromise.catch(() => {});
      return loadDealers(options);
    }
    if (!force && state.dealers.length && Date.now() - state.dealersLoadedAt < 60000) return state.dealers;
    state.dealersLoadPromise = (async () => {
    const data = await api('/api/master/dealers');
    state.dealers = data.dealers || [];
    if (isAdminUser()) {
      state.assignedDealers = state.dealers.filter((dealer) => dealer.active !== false && !isTestDealer(dealer));
      storageSet('dakshAssignedDealers', JSON.stringify(state.assignedDealers));
    }
    if (!isAdminUser() && (!state.assignedDealers || !state.assignedDealers.length)) {
      state.assignedDealers = state.dealers.filter((dealer) => !isTestDealer(dealer));
      storageSet('dakshAssignedDealers', JSON.stringify(state.assignedDealers));
    }
    const realDealers = state.dealers.filter((dealer) => !isTestDealer(dealer));
    ensureActiveDealerSelection();
    $$('.dealerSelect').forEach((select) => {
      const selected = cleanDealerCode(select.value);
      // Administrators can select a new dealer for setup before its first audit.
      // Operational controls still require an active audit.
      const scanDealers = dealerOptionsForControl(select, realDealers);
      const firstOption = !isAdminUser()
        ? '<option value="">Select Dealer</option>'
        : (select.closest('#reportFilters') ? '<option value="">Select Dealer</option>' : (['dashboardDealerSelect', 'dashboardAuditDealerSelect'].includes(select.id) ? '<option value="">Select Dealer</option>' : (select.classList.contains('bin-transfer-dealer') || select.id === 'binManagementDealer' || select.closest('#binSequenceTab') || select.closest('#reconciliation')) ? '<option value="">Select Dealer</option>' : '<option value="">All Dealers</option>'));
      select.innerHTML = firstOption + scanDealers.map((dealer) => (
        `<option value="${escapeHtml(dealer.dealerCode)}">${escapeHtml(formatDealerDisplay(dealer))}</option>`
      )).join('');
      const activeDealer = state.activeAudit && state.activeAudit.dealerCode ? cleanDealerCode(state.activeAudit.dealerCode) : '';
      const scopedDealer = activeDealerId();
      const preferred = select.id === 'scanHistoryDealer'
        ? (scopedDealer || activeDealer || selected)
        : isReconciliationDealerSelect(select)
          ? (selected || scopedDealer || activeDealer)
        : select.closest('#reportFilters')
          ? (selected || scopedDealer || activeDealer)
          : ['dashboardDealerSelect', 'dashboardAuditDealerSelect'].includes(select.id)
            ? (cleanDealerCode(state.dashboardDealerCode || '') || scopedDealer || activeDealer || selected)
            : (scopedDealer || selected || (select.classList.contains('bin-transfer-dealer') ? activeDealer : ''));
      select.value = Array.from(select.options).some((option) => option.value === preferred) ? preferred : select.options[0].value;
      syncDealerSelectDisplay(select);
    });
    if (!state.dashboardDealerCode) state.dashboardDealerCode = cleanDealerCode($('#dashboardAuditDealerSelect')?.value || $('#dashboardDealerSelect')?.value || activeDealerId() || '');
    if (state.dashboardDealerCode) ['#dashboardDealerSelect', '#dashboardAuditDealerSelect'].forEach((selector) => {
      const select = $(selector);
      if (select) { setDealerSelectValue(select, state.dashboardDealerCode); syncDealerSelectDisplay(select); }
    });
    renderActiveDealerSwitch();
    renderDealerAccessOptions();
    updateActiveAuditUi();
    const cleanupOptions = '<option value="">Select Dealer</option>' + state.dealers.map((dealer) => (
      `<option value="${escapeHtml(dealer.dealerCode)}">${escapeHtml(formatDealerDisplay(dealer))}</option>`
    )).join('');
    $$('.cleanupDealerSelect').forEach((select) => {
      const selected = select.value;
      select.innerHTML = cleanupOptions;
      select.value = selected;
      syncDealerSelectDisplay(select);
    });
    renderDealerMaster();
    state.dealersLoadedAt = Date.now();
    syncReportDealerAfterDealerRefresh();
    return state.dealers;
    })();
    try {
      return await state.dealersLoadPromise;
    } finally {
      state.dealersLoadPromise = null;
    }
  }

  function fillSelectOptions(select, values, emptyLabel) {
    if (!select) return;
    const selected = select.value;
    const cleanValues = Array.from(new Set((values || []).map((value) => String(value || '').trim()).filter(Boolean)))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    select.innerHTML = `<option value="">${escapeHtml(emptyLabel)}</option>` + cleanValues.map((value) => (
      `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`
    )).join('');
    select.value = cleanValues.includes(selected) ? selected : '';
  }

  function refreshReportSubGroupOptions() {
    const group = $('#reportProductGroupFilter')?.value || '';
    const subGroups = group && state.reportGroupSubGroups[group] && state.reportGroupSubGroups[group].length
      ? state.reportGroupSubGroups[group]
      : state.reportProductSubGroups;
    fillSelectOptions($('#reportProductSubGroupFilter'), subGroups, 'All Product SubGroups');
  }

  async function loadCategories() {
    if (state.reportFilterDropdownsLoadedAt && Date.now() - state.reportFilterDropdownsLoadedAt < 5 * 60 * 1000) {
      return;
    }
    const data = await api('/api/master/filters');
    state.categories = data.categories || [];
    state.reportProductGroups = data.groups || [];
    state.reportProductSubGroups = data.subGroups || [];
    state.reportGroupSubGroups = data.groupSubGroups || {};
    state.reportFilterDropdownsLoadedAt = Date.now();
    fillSelectOptions($('#reportCategoryFilter'), state.categories, 'All Categories');
    fillSelectOptions($('#reportProductGroupFilter'), state.reportProductGroups, 'All Product Groups');
    refreshReportSubGroupOptions();
  }

  async function loadCatalogueRequiredColumns() {
    const body = $('#catalogueRequiredColumnsBody');
    if (!body) return;
    try {
      const data = await api('/api/master-catalogue/required-columns');
      const columns = data.columns || [];
      body.innerHTML = columns.map((col) => `
        <tr>
          <td>${escapeHtml(col.label || col.field || '')}</td>
          <td style="font-family: monospace; font-size: 11px;">${escapeHtml((col.aliases || []).join(', '))}</td>
          <td>${col.mandatory ? '<span class="catalogue-required-yes">Yes</span>' : '<span class="catalogue-required-no">No</span>'}</td>
          <td>${escapeHtml(col.description || '')}</td>
        </tr>
      `).join('') || '<tr><td colspan="4" class="muted">No required columns configured</td></tr>';
    } catch (error) {
      body.innerHTML = `<tr><td colspan="4" class="muted">${escapeHtml(error.message || 'Failed to load column reference')}</td></tr>`;
    }
  }

  async function connectDevice() {
    if (!isMobileClient()) return;
    if (!state.serverInfo) await loadHealth();
    await api('/api/devices/connect', {
      method: 'POST',
      body: {
        deviceId: ensureDeviceId(),
        deviceName: 'Mobile Scanner',
        model: navigator.platform || '',
        deviceType: 'mobile',
        dealerCode: currentDealerCode(),
        serverUrl: state.serverInfo ? state.serverInfo.serverUrl : ''
      }
    });
  }

  async function sendHeartbeat() {
    if (!isMobileClient()) return;
    try {
      if (!state.serverInfo) await loadHealth();
      const counts = syncCounts();
      await api('/api/devices/heartbeat', {
        method: 'POST',
        body: {
          deviceId: ensureDeviceId(),
          deviceName: 'Mobile Scanner',
          model: navigator.platform || '',
          deviceType: 'mobile',
          dealerCode: currentDealerCode(),
          serverUrl: state.serverInfo ? state.serverInfo.serverUrl : '',
          pendingCount: counts.total,
          failedCount: counts.failed,
          syncStatus: counts.failed ? 'failed' : 'working'
        }
      });
      setHeaderDeviceStatus(state.activeDeviceCount || 0);
    } catch (error) {
      setHeaderDeviceStatus(0);
    }
  }

  function updateDashboardCards(stats = {}) {
    setDashboardKpiValue('dashTotalParts', wholeNumber(stats.totalUniqueScannedParts || 0));
    const dashboardSystemDlc = Number(stats.systemStockValue || 0);
    const dashboardPhysicalDlc = Number(stats.actualStockValueDLC ?? stats.totalScannedValue ?? 0);
    const dashboardDifferenceDlc = dashboardPhysicalDlc - dashboardSystemDlc;
    setDashboardKpiValue('dashSystemStockDlc', `₹ ${money2(dashboardSystemDlc)}`);
    setDashboardKpiValue('dashStockDifferenceDlc', `${dashboardDifferenceDlc < 0 ? '-' : '+'}₹ ${money2(Math.abs(dashboardDifferenceDlc))}`);
    setText('dashStockDifferencePercent', dashboardSystemDlc > 0 ? `${dashboardDifferenceDlc >= 0 ? '+' : ''}${((dashboardDifferenceDlc / dashboardSystemDlc) * 100).toFixed(1)}% vs system stock` : 'No system stock uploaded');
    setDashboardKpiValue('dashToday', wholeNumber(stats.totalScannedToday || 0));
    setDashboardKpiValue('dashTotalScanQty', wholeNumber(stats.totalScannedQuantity || stats.totalQuantity || stats.partsScanned || stats.totalScanQty || 0));
    setDashboardKpiValue('dashScanRows', wholeNumber(stats.totalScanRecords ?? stats.scanRows ?? 0));
    setDashboardKpiValue('dashStockValueDlc', `₹ ${money2(dashboardPhysicalDlc)}${stats.physicalDlcIncomplete ? ' (Partial)' : ''}`);
const dlcNote = $('#dashStockValueDlc')?.parentElement?.querySelector('small');
if (dlcNote) dlcNote.textContent = stats.physicalDlcIncomplete ? 'Known DLC only - missing prices pending' : 'Current audit value';
    setDashboardKpiValue('dashboardPhysicalStockQty', wholeNumber(stats.physicalBinStockQty || 0));
    setDashboardKpiValue('dashboardFittedStockQty', wholeNumber(stats.fittedWorkshopQty || 0));
    setDashboardKpiValue('dashboardTotalDealerStockQty', wholeNumber(stats.totalDealerStockQty || 0));
    setDashboardKpiValue('dashDamage', wholeNumber(stats.damageCount || 0));
    setDashboardKpiValue('dashDuplicates', wholeNumber(stats.duplicateCount || 0));
    setDashboardKpiValue('dashMultiBinParts', wholeNumber(stats.multipleBinPartCount || 0));
    setDashboardKpiValue('dashInventoryCount', wholeNumber(stats.totalUniqueScannedParts || stats.totalScanRecords || 0));
    setDashboardKpiValue('dashConnectedScanners', wholeNumber(stats.activeDevices || 0));
    setDashboardKpiValue('dashOfflineDevices', wholeNumber(stats.offlineDevices || 0));
    setDashboardKpiValue('dashboardPendingKpi', wholeNumber(stats.pendingSyncCount || stats.pendingSync || 0));
    // The reconciliation response owns the completion ring. Dashboard stats use
    // a different denominator and must not briefly reset the visible audit.
    setDashboardKpiValue('auditLiveInventory', wholeNumber(stats.totalUniqueScannedParts || stats.totalScanRecords || 0));
    // The audit legend is filled from the dealer reconciliation report, not sync queue counters.
    setDashboardKpiValue('auditFailed', wholeNumber(stats.failedCount || 0));
    setDashboardKpiValue('auditConnectedScanners', wholeNumber(stats.activeDevices || 0));
    setDashboardKpiValue('auditOfflineDevices', wholeNumber(stats.offlineDevices || 0));
    const scannedValue = Number(stats.actualStockValueDLC || stats.totalScannedValue || 0);
    const systemValue = Number(stats.systemStockValue || stats.masterStockValue || stats.totalSystemValue || 0);
    const chartMax = Math.max(systemValue, scannedValue, 1);
    setDashboardKpiValue('dashboardSystemValue', `₹ ${money2(systemValue)}`);
    setDashboardKpiValue('dashboardScannedValue', `₹ ${money2(scannedValue)}`);
    const systemBar = $('#dashboardSystemValueBar');
    const scannedBar = $('#dashboardScannedValueBar');
    if (systemBar) systemBar.style.height = `${systemValue > 0 ? Math.max(4, Math.round((systemValue / chartMax) * 100)) : 0}%`;
    if (scannedBar) scannedBar.style.height = `${scannedValue > 0 ? Math.max(4, Math.round((scannedValue / chartMax) * 100)) : 0}%`;
    const stockProgress = $('#dashboardStockProgress');
    const valueCard = $('#dashboard .dashboard-value-card');
    if (stockProgress && valueCard) {
      const percent = systemValue > 0 ? Math.max(0, (scannedValue / systemValue) * 100) : null;
      const stage = percent === null ? 'unavailable' : percent >= 100 ? 'complete' : percent >= 90 ? 'near' : percent >= 60 ? 'progress' : percent >= 30 ? 'started' : 'early';
      valueCard.dataset.progressStage = stage;
      stockProgress.textContent = percent === null ? 'No system stock' : `${Math.round(percent)}% scanned`;
      stockProgress.title = percent === null ? 'Upload system stock to compare audit progress' : `${Math.round(percent)}% of system stock value scanned`;
    }
    setDashboardKpiValue('dashboardDealerStockLineCount', wholeNumber(stats.dealerStockPartLines || stats.uploadedPartLineCount || 0));
    if (stats.activeDevices !== undefined) setHeaderDeviceStatus(Number(stats.activeDevices || 0));
  }

  function dashboardScanSourceText(scan = {}) {
    return [
      scan.source,
      scan.scanSource,
      scan.entryMode,
      scan.entryChannel,
      scan.entrySource,
      scan.scanMode
    ].map((value) => String(value || '').trim()).filter(Boolean).join(' ').toLowerCase();
  }

  function dashboardIsManualScan(scan = {}) {
    return /manual/.test(dashboardScanSourceText(scan)) || /manual/.test(scanEntrySourceLabel(scan));
  }

  function dashboardIsFailedScan(scan = {}) {
    if (normalizedDisplaySyncStatus(scan) === 'failed') return true;
    return /fail|error|rejected/i.test([
      scan.syncStatus,
      scan.status,
      scan.scanStatus,
      scan.errorMessage
    ].map((value) => String(value || '').trim()).filter(Boolean).join(' '));
  }

  function dashboardOverviewBucket(scan = {}) {
    if (dashboardIsFailedScan(scan)) return 'failed';
    if (dashboardIsManualScan(scan)) return 'manual';
    const scanType = String(scan.scanType || scan.type || '').trim().toUpperCase();
    if (scanType === 'OUTWARD') return 'outward';
    return 'inward';
  }

  function dashboardOverviewCounts(stats = {}, scans = []) {
    void scans;
    const toCount = (value) => {
      const number = Number(value);
      return Number.isFinite(number) && number > 0 ? number : 0;
    };
    const distribution = stats.scanTypeDistribution || {};
    const inward = toCount(distribution.inward ?? stats.totalInward);
    const outward = toCount(distribution.outward ?? stats.totalOutward);
    const manual = toCount(distribution.manual ?? stats.manualCount ?? stats.manualScanCount ?? stats.manualScans);
    const damage = toCount(distribution.damage ?? stats.damageCount);
    const fitted = toCount(distribution.fitted ?? stats.fittedCount ?? stats.totalFitted);
    const needsReview = toCount(distribution.needsReview ?? stats.scanQuantityBridge?.unclassifiedQuantity);
    const failed = toCount(stats.failedCount || stats.mismatchCount);
    const total = [
      distribution.total,
      stats.totalScannedQuantity,
      stats.totalQuantity,
      stats.partsScanned,
      stats.totalScanQty,
      stats.totalScanRecords,
      stats.scanRows,
      stats.totalScannedToday
    ].map(toCount).find((value) => value > 0) || (inward + outward + manual + damage + fitted);
    return { inward, outward, manual, damage, fitted, needsReview, failed, total };
  }

  function renderDashboardQuickOverview(stats = {}, scans = []) {
    const counts = dashboardOverviewCounts(stats, scans);
    const fallbackTotal = Number(String($('#dashTotalScanQty')?.textContent || '').replace(/[^\d.-]/g, '')) || 0;
    if (!counts.total && fallbackTotal > 0) {
      counts.total = fallbackTotal;
    }
    const total = Math.max(0, Number(counts.total || 0));
    const values = [
      ['Inward', 'dashboardDistributionInward', 'dashboardDistributionInwardBar', counts.inward],
      ['Outward', 'dashboardDistributionOutward', 'dashboardDistributionOutwardBar', counts.outward],
      ['Manual', 'dashboardDistributionManual', 'dashboardDistributionManualBar', counts.manual],
      ['Damage', 'dashboardDistributionDamage', 'dashboardDistributionDamageBar', counts.damage],
      ['Fitted', 'dashboardDistributionFitted', 'dashboardDistributionFittedBar', counts.fitted],
      ['Needs review', 'dashboardDistributionNeedsReview', 'dashboardDistributionNeedsReviewBar', counts.needsReview]
    ];
    values.forEach(([, id, barId, value]) => {
      const percent = total > 0 ? Math.round((Number(value || 0) / total) * 100) : 0;
      setText(id, `${wholeNumber(value)} (${percent}%)`);
      const bar = $(`#${barId}`);
      if (bar) bar.style.width = `${Math.min(100, percent)}%`;
    });
  }

  function scanQuantity(scan = {}, fallback = 0) {
    const value = scan.qty !== undefined && scan.qty !== null && scan.qty !== '' ? scan.qty : scan.quantity;
    return value !== undefined && value !== null && value !== '' ? value : fallback;
  }

  function scanHistoryPartNumber(scan = {}) {
    return normalizePartText(scan.partNumber || scan.part || scan.normalizedPartNumber || '');
  }

  function scanHistoryQuantity(scan = {}, fallback = 1) {
    const qty = Number(scanQuantity(scan, fallback));
    return Number.isFinite(qty) && qty > 0 ? qty : fallback;
  }

  function scanHistorySummary(records = [], summary = {}) {
    const visibleTotalQty = records.reduce((sum, scan) => sum + scanHistoryQuantity(scan, 1), 0);
    const visibleParts = new Set(records.map(scanHistoryPartNumber).filter(Boolean));
    return {
      scanRows: Number(summary.scanRows ?? summary.totalRecords ?? summary.totalRows ?? records.length),
      partsScanned: Number(summary.netAvailableQuantity ?? summary.partsScanned ?? summary.totalQuantity ?? visibleTotalQty),
      uniqueParts: Number(summary.uniqueParts ?? summary.uniquePartCount ?? visibleParts.size),
      visibleRows: Number(summary.visibleRows ?? records.length)
    };
  }

  function updateScanHistorySummary(records = [], summary = {}) {
    const totals = scanHistorySummary(records, summary);
    const recentOnly = summary.summaryScope === 'recent';
    setText('scanHistoryQtyLabel', recentOnly ? 'Search for net quantity' : 'Net available quantity');
    setText('scanHistoryTotalQty', recentOnly ? '—' : wholeNumber(totals.partsScanned));
    setText('scanHistoryTotalRows', wholeNumber(recentOnly ? records.length : (summary.totalRows ?? totals.scanRows)));
    setText('scanHistoryUniqueParts', wholeNumber(recentOnly ? new Set(records.map(scanHistoryPartNumber).filter(Boolean)).size : totals.uniqueParts));
    setText('scanHistoryVisibleRows', wholeNumber(records.length));
  }

  const SCAN_HISTORY_SORT_LABELS = {
    time: 'Time',
    partNumber: 'Part Number',
    partDescription: 'Part Description',
    productCategory: 'Product Category',
    mrp: 'MRP',
    dlc: 'DLC',
    productGroup: 'Product Group',
    model: 'Model',
    year: 'Year',
    qty: 'Qty',
    totalQty: 'Total Qty',
    type: 'Type',
    bin: 'Bin',
    dealer: 'Dealer',
    device: 'Device',
    status: 'Status'
  };
  const SCAN_HISTORY_NUMERIC_SORTS = new Set(['time', 'mrp', 'dlc', 'qty', 'totalQty']);
  const SCAN_HISTORY_DESC_FIRST = new Set(['time', 'mrp', 'dlc', 'qty', 'totalQty']);

  function scanHistoryDefaultSort() {
    return { key: 'time', direction: 'desc' };
  }

  function normalizeScanHistorySort(sort = state.scanHistorySort) {
    const fallback = scanHistoryDefaultSort();
    const key = Object.prototype.hasOwnProperty.call(SCAN_HISTORY_SORT_LABELS, sort && sort.key) ? sort.key : fallback.key;
    const direction = String(sort && sort.direction || fallback.direction).toLowerCase() === 'asc' ? 'asc' : 'desc';
    return { key, direction };
  }

  function scanHistoryTimeValue(scan = {}) {
    const value = scan.timestamp || scan.scanTime || scan.createdAt || scan.updatedAt || '';
    const time = new Date(value).getTime();
    return Number.isFinite(time) ? time : 0;
  }

  function scanHistorySortValue(scan = {}, key = '') {
    switch (key) {
      case 'time':
        return scanHistoryTimeValue(scan);
      case 'partNumber':
        return scanHistoryPartNumber(scan);
      case 'partDescription':
        return scan.partDescription || scan.partName || scan.description || scanHistoryPartNumber(scan);
      case 'productCategory':
        return scan.productCategory || scan.category || '';
      case 'mrp':
        return Number(scan.displayMRP ?? scan.currentCatalogueMRP ?? scan.valuationMRP ?? scan.mrp ?? 0) || 0;
      case 'dlc':
        return Number(scan.currentCatalogueDLC ?? scan.dlc ?? 0) || 0;
      case 'productGroup':
        return scan.productGroup || '';
      case 'model':
        return scan.model || '';
      case 'year':
        return scan.manufacturingYear || scan.year || '';
      case 'qty':
        return Number(scanQuantity(scan, 0)) || 0;
      case 'totalQty':
        return Number(scan.totalQty ?? scan.totalQuantity ?? scanHistoryQuantity(scan, 1)) || 0;
      case 'type':
        return scan.scanType || scan.type || '';
      case 'bin':
        return scan.binLocation || scan.bin || '';
      case 'dealer':
        return scan.dealerName || scan.dealerCode || '';
      case 'device':
        return scan.deviceName || scan.deviceId || '';
      case 'status':
        return normalizedDisplaySyncStatus(scan) || scan.syncStatus || scan.scanStatus || scan.status || '';
      default:
        return '';
    }
  }

  function compareScanHistoryValues(left, right, key) {
    const leftValue = scanHistorySortValue(left, key);
    const rightValue = scanHistorySortValue(right, key);
    if (SCAN_HISTORY_NUMERIC_SORTS.has(key)) {
      return (Number(leftValue) || 0) - (Number(rightValue) || 0);
    }
    return String(leftValue || '').localeCompare(String(rightValue || ''), undefined, {
      numeric: true,
      sensitivity: 'base'
    });
  }

  function sortScanHistoryRecords(records = [], sort = state.scanHistorySort) {
    const sortState = normalizeScanHistorySort(sort);
    state.scanHistorySort = sortState;
    const direction = sortState.direction === 'asc' ? 1 : -1;
    return (Array.isArray(records) ? records : []).slice().sort((left, right) => {
      const primary = compareScanHistoryValues(left, right, sortState.key);
      if (primary !== 0) return primary * direction;
      const timeFallback = scanHistoryTimeValue(right) - scanHistoryTimeValue(left);
      if (timeFallback !== 0) return timeFallback;
      return scanHistoryRecordId(left).localeCompare(scanHistoryRecordId(right), undefined, { numeric: true, sensitivity: 'base' });
    });
  }

  function isBarcodeWorkspaceActive() {
    return Boolean($('#barcodeEntry')?.classList.contains('active'));
  }

  function configureScanHistoryLayout() {
    const table = $('#scanHistoryRows')?.closest('table');
    if (!table?.tHead) return;
    const compact = isBarcodeWorkspaceActive();
    if (!state.scanHistoryFullHeader) state.scanHistoryFullHeader = table.tHead.innerHTML;
    const mode = compact ? 'barcode' : 'full';
    if (table.dataset.workspaceMode !== mode) {
      table.dataset.workspaceMode = mode;
      Array.from(table.tHead.rows[0].children).forEach((th) => { delete th.dataset.originalIndex; });
      table.querySelector('colgroup')?.remove();
      if (compact) {
        const columns = [['select', ''], ['row', '#'], ['time', 'Date & Time'], ['type', 'Type'], ['part-number', 'Part Number'], ['part-description', 'Description'], ['bin', 'Bin Location'], ['qty', 'Qty'], ['mrp', 'MRP (₹)'], ['dlc', 'DLC (₹)'], ['regdNo', 'Regd No'], ['jobCardNo', 'Job Card No'], ['device', 'Device'], ['action', 'Action']];
        table.tHead.innerHTML = `<tr>${columns.map(([key, title]) => `<th data-col-key="${key}"${['time', 'type', 'part-number', 'part-description', 'bin', 'qty', 'mrp', 'dlc', 'device'].includes(key) ? ` data-sort-key="${key === 'part-number' ? 'partNumber' : key === 'part-description' ? 'partDescription' : key}"` : ''}>${key === 'select' ? '<input id="scanHistorySelectAll" type="checkbox" aria-label="Select all matching scans">' : title}</th>`).join('')}</tr>`;
      } else {
        table.tHead.innerHTML = state.scanHistoryFullHeader;
      }
      table.tHead.querySelector('#scanHistorySelectAll')?.removeAttribute('data-workspace-bound');
    }
    setText('scanHistoryTitle', compact ? 'Recent Scan History' : 'Scan History');
    const filters = $('#scanHistoryFilters');
    const searching = Boolean(filters?.elements.part.value || filters?.elements.bin.value || filters?.elements.type.value);
    setText('scanHistoryScopeBadge', searching || (state.scanHistoryPage || 1) > 1 ? 'Search Results' : 'Last 20 Scans');
    bindScanHistorySelection();
  }

  function bindScanHistorySelection() {
    const checkbox = $('#scanHistorySelectAll');
    if (!checkbox || checkbox.dataset.workspaceBound === 'true') return;
    checkbox.dataset.workspaceBound = 'true';
    checkbox.checked = Boolean(state.scanHistorySelectAllMatching);
    checkbox.addEventListener('change', (event) => {
      state.scanHistorySelectAllMatching = event.target.checked;
      $$('.scan-history-checkbox').forEach((box) => { box.checked = event.target.checked; });
    });
    const body = $('#scanHistoryRows');
    if (!body || body.dataset.selectionBound === 'true') return;
    body.dataset.selectionBound = 'true';
    body.addEventListener('change', (event) => {
      if (!event.target.matches('.scan-history-checkbox')) return;
      // Once a row is manually changed, use the explicit visible selection.
      // This prevents an unchecked row from being unexpectedly deleted.
      if (state.scanHistorySelectAllMatching && !event.target.checked) {
        state.scanHistorySelectAllMatching = false;
        const selectAll = $('#scanHistorySelectAll');
        if (selectAll) selectAll.checked = false;
      }
    });
  }

  function renderScanHistoryRecords(records = state.scanHistoryRecords || [], summary = state.scanHistorySummary || {}) {
    const body = $('#scanHistoryRows');
    if (!body) return;
    configureScanHistoryLayout();
    const rows = (Array.isArray(records) ? records : []).slice(0, 20);
    body.innerHTML = rows.length ? rows.map((scan, index) => scanHistoryRow(scan, index)).join('') : `<tr><td colspan="${isBarcodeWorkspaceActive() ? 14 : 18}" class="muted">No scan history found</td></tr>`;
    if (state.scanHistorySelectAllMatching) {
      $$('.scan-history-checkbox', body).forEach((box) => { box.checked = true; });
    }
    const table = body.closest('table');
    if (table) enhanceDataTable(table, scanHistoryLayoutStorageKey());
    const resetLayout = $('#scanHistoryResetLayout');
    if (resetLayout && resetLayout.dataset.bound !== 'true') {
      resetLayout.dataset.bound = 'true';
      resetLayout.addEventListener('click', () => {
        localStorage.removeItem(scanHistoryLayoutStorageKey());
        const currentTable = $('#scanHistoryRows')?.closest('table');
        if (!currentTable) return;
        currentTable.dataset.workspaceMode = '';
        renderScanHistoryRecords(state.scanHistoryRecords || [], state.scanHistorySummary || {});
      });
    }
    updateScanHistorySummary(rows, summary);
    bindScanHistoryActions();
    renderScanHistorySortHeaders();
  }

  function initScanHistorySorting(table = $('#scanHistoryRows')?.closest('table')) {
    if (!table || !table.tHead || !table.tHead.rows.length) return;
    table.classList.add('scan-history-sortable-table');
    Array.from(table.tHead.rows[0].children).forEach((th) => {
      const key = th.dataset.sortKey || '';
      if (!Object.prototype.hasOwnProperty.call(SCAN_HISTORY_SORT_LABELS, key)) return;
      const label = th.dataset.sortLabel || String(th.textContent || SCAN_HISTORY_SORT_LABELS[key]).replace(/\s+/g, ' ').trim();
      th.dataset.sortLabel = label || SCAN_HISTORY_SORT_LABELS[key];
      th.classList.add('scan-history-sortable');
      if (th.querySelector('.scan-history-sort-button')) return;
      const resizer = th.querySelector('.column-resizer');
      Array.from(th.childNodes).forEach((node) => {
        if (node !== resizer) node.remove();
      });
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'scan-history-sort-button';
      button.dataset.sortKey = key;
      button.setAttribute('aria-label', `Sort ${th.dataset.sortLabel}`);
      button.title = `Sort ${th.dataset.sortLabel}`;
      const labelNode = document.createElement('span');
      labelNode.className = 'scan-history-sort-label';
      labelNode.textContent = th.dataset.sortLabel;
      const indicator = document.createElement('span');
      indicator.className = 'scan-history-sort-indicator is-none';
      indicator.setAttribute('aria-hidden', 'true');
      const up = document.createElement('span');
      up.className = 'scan-history-sort-caret scan-history-sort-up';
      const down = document.createElement('span');
      down.className = 'scan-history-sort-caret scan-history-sort-down';
      const screenReader = document.createElement('span');
      screenReader.className = 'sr-only scan-history-sort-status';
      indicator.append(up, down);
      button.append(labelNode, indicator, screenReader);
      const dragHandle = document.createElement('span');
      dragHandle.className = 'column-drag-handle';
      dragHandle.draggable = true;
      dragHandle.title = 'Drag to move column';
      dragHandle.setAttribute('aria-label', `Move ${th.dataset.sortLabel} column`);
      dragHandle.textContent = '⋮⋮';
      th.appendChild(dragHandle);
      if (resizer) th.insertBefore(button, resizer);
      else th.appendChild(button);
    });
    if (table.dataset.scanHistorySortBound !== 'true') {
      table.dataset.scanHistorySortBound = 'true';
      table.tHead.addEventListener('click', (event) => {
        const button = event.target.closest('.scan-history-sort-button');
        if (!button) return;
        const key = button.dataset.sortKey || button.closest('th')?.dataset.sortKey || '';
        if (!Object.prototype.hasOwnProperty.call(SCAN_HISTORY_SORT_LABELS, key)) return;
        const current = normalizeScanHistorySort();
        const direction = current.key === key
          ? (current.direction === 'asc' ? 'desc' : 'asc')
          : (SCAN_HISTORY_DESC_FIRST.has(key) ? 'desc' : 'asc');
        state.scanHistorySort = { key, direction };
        state.scanHistoryRecords = sortScanHistoryRecords(state.scanHistoryRecords || [], state.scanHistorySort);
        renderScanHistoryRecords(state.scanHistoryRecords, state.scanHistorySummary || {});
        enhanceCoreTables();
      });
    }
    renderScanHistorySortHeaders(table);
  }

  function renderScanHistorySortHeaders(table = $('#scanHistoryRows')?.closest('table')) {
    if (!table || !table.tHead || !table.tHead.rows.length) return;
    const sort = normalizeScanHistorySort();
    Array.from(table.tHead.rows[0].children).forEach((th) => {
      const key = th.dataset.sortKey || '';
      if (!Object.prototype.hasOwnProperty.call(SCAN_HISTORY_SORT_LABELS, key)) return;
      const sorted = key === sort.key;
      th.classList.toggle('sorted-asc', sorted && sort.direction === 'asc');
      th.classList.toggle('sorted-desc', sorted && sort.direction === 'desc');
      th.setAttribute('aria-sort', sorted ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none');
      const indicator = th.querySelector('.scan-history-sort-indicator');
      if (indicator) {
        indicator.classList.toggle('is-none', !sorted);
        indicator.classList.toggle('is-asc', sorted && sort.direction === 'asc');
        indicator.classList.toggle('is-desc', sorted && sort.direction === 'desc');
      }
      const label = th.dataset.sortLabel || SCAN_HISTORY_SORT_LABELS[key];
      const button = th.querySelector('.scan-history-sort-button');
      if (button) {
        button.setAttribute('aria-label', sorted ? `${label}, sorted ${sort.direction === 'asc' ? 'ascending' : 'descending'}. Activate to sort ${sort.direction === 'asc' ? 'descending' : 'ascending'}.` : `Sort ${label}`);
        button.title = sorted ? `${label} sorted ${sort.direction === 'asc' ? 'ascending' : 'descending'}` : `Sort ${label}`;
      }
      const status = th.querySelector('.scan-history-sort-status');
      if (status) status.textContent = sorted ? `Sorted ${sort.direction === 'asc' ? 'ascending' : 'descending'}` : 'Not sorted';
    });
  }

  function scanHistoryQueryParams() {
    const params = new URLSearchParams(queryFromForm($('#scanHistoryFilters')));
    const allDealers = isBarcodeWorkspaceActive() && isAdminUser() && $('#scanHistoryFilters')?.elements.dealerCode.value === '';
    const dealerCode = allDealers ? 'ALL' : cleanDealerCode(params.get('dealerCode') || selectedScanDealerCode());
    if (dealerCode && dealerCode !== 'ALL') {
      params.set('dealerCode', dealerCode);
      params.delete('dealer');
    } else {
      params.delete('dealerCode');
    }
    const hasSearch = Boolean(params.get('part') || params.get('bin') || params.get('type') || params.get('dealer') || params.get('from') || params.get('to'));
    if (!hasSearch) {
      params.set('page', '1');
      params.set('recent', '1');
    } else {
      params.set('page', String(state.scanHistoryPage || 1));
      params.delete('recent');
    }
    params.set('limit', '20');
    if (isBarcodeWorkspaceActive()) params.set('partMatch', 'partial');
    return params;
  }

  function scanHistoryFieldText(scan = {}, fields = []) {
    return fields.map((field) => scan[field] || '').join(' ').toUpperCase();
  }

  function scanLooksLikeTestRecord(scan = {}) {
    return /SYNCPT|SCAN TEST|SYNC TEST/i.test([
      scan.dealerCode,
      scan.dealerName,
      scan.deviceId,
      scan.deviceName,
      scan.rawUpi,
      scan.rawScan,
      scan.rawScanString,
      scan.staffName,
      scan.partName,
      scan.partDescription
    ].filter(Boolean).join(' '));
  }

  function scanMatchesScanHistoryFilters(scan = {}) {
    const params = scanHistoryQueryParams();
    const dealerCode = cleanDealerCode(params.get('dealerCode') || '');
    if (dealerCode && dealerCode !== 'ALL' && cleanDealerCode(scan.dealerCode || '') !== dealerCode) return false;

    const part = normalizePartText(params.get('part') || '');
    if (part) {
      const text = scanHistoryFieldText(scan, ['part', 'partNumber', 'normalizedPartNumber', 'rawScan', 'rawScanString', 'rawUpi']);
      if (!text.includes(part)) return false;
    }

    const bin = String(params.get('bin') || '').trim().toUpperCase();
    if (bin) {
      const text = scanHistoryFieldText(scan, ['bin', 'binLocation']);
      if (!text.includes(bin)) return false;
    }

    const type = String(params.get('type') || '').trim().toUpperCase();
    if (type && String(scan.scanType || scan.type || '').trim().toUpperCase() !== type) return false;

    const testScanMode = String(params.get('testScanMode') || 'real').trim().toLowerCase();
    if (testScanMode === 'real' && scanLooksLikeTestRecord(scan)) return false;
    if (testScanMode === 'test' && !scanLooksLikeTestRecord(scan)) return false;
    return true;
  }

  function scanEntrySourceLabel(scan = {}) {
    if (scan.scanSourceLabel) return scan.scanSourceLabel;
    const source = String(scan.source || scan.scanSource || '').trim().toLowerCase();
    const deviceId = String(scan.deviceId || '').trim().toUpperCase();
    const channel = deviceId.startsWith('MOB-') || /mobile|camera|qr|ocr/.test(source) ? 'Mobile' : deviceId.startsWith('WEB-') ? 'Web' : 'Server';
    if (/manual/.test(source)) return `${channel} Manual Entry`;
    if (/barcode|scanner|qr|camera|mobile|ocr/.test(source)) return `${channel} Barcode/QR Scan`;
    return `${channel} System/API`;
  }

  function scanStreamRow(scan = {}) {
    const syncStatus = normalizedDisplaySyncStatus(scan) || 'pending';
    const partDescription = scan.partDescription || scan.partName || scan.description || scan.part || '-';
    const entryBy = scan.enteredByName || scan.staffName || scan.userName || scan.userId || scanEntrySourceLabel(scan);
    return `
      <tr>
        <td>${escapeHtml(compactDateTime(scan.timestamp))}</td>
        <td>${partLink(scan.partNumber || scan.part || scan.normalizedPartNumber || '', 'table-link', {
          removeMode: isAdminUser() ? 'scan' : '',
          scanId: scanHistoryRecordId(scan),
          dealerCode: scan.dealerCode || '',
          auditId: scan.auditId || '',
          copyLabel: 'Part number'
        })}</td>
        <td>${escapeHtml(partDescription)}</td>
        <td>${escapeHtml(scanQuantity(scan, 0))}</td>
        <td>${escapeHtml(scan.binLocation || scan.bin)}</td>
        <td>${escapeHtml(entryBy)}</td>
      </tr>
    `;
  }

  function safeScanStreamRow(scan = {}) {
    const partDescription = scan.partDescription || scan.partName || scan.description || scan.part || '-';
    const entryBy = scan.enteredByName || scan.staffName || scan.userName || scan.userId || scanEntrySourceLabel(scan);
    return `
      <tr>
        <td>${escapeHtml(compactDateTime(scan.timestamp || scan.scanTime || scan.createdAt || ''))}</td>
        <td>${partLink(scan.partNumber || scan.part || scan.normalizedPartNumber || '', 'table-link', {
          removeMode: isAdminUser() ? 'scan' : '',
          scanId: scanHistoryRecordId(scan),
          dealerCode: scan.dealerCode || '',
          auditId: scan.auditId || '',
          copyLabel: 'Part number'
        })}</td>
        <td>${escapeHtml(partDescription)}</td>
        <td>${escapeHtml(scanQuantity(scan, 0))}</td>
        <td>${escapeHtml(scan.binLocation || scan.bin || '-')}</td>
        <td>${escapeHtml(entryBy)}</td>
      </tr>
    `;
  }

  function renderScanStream(scans = [], options = {}) {
    const body = $('#streamRows');
    try {
      const merged = mergeScanStreamRecords(scans);
      const rows = options.skipActiveAuditFilter === true ? merged : filterActiveAuditScans(merged);
      state.scanStreamRecords = rows;
      renderDashboardQuickOverview(state.dashboardStats || {}, rows);
      renderDashboardTopBins(rows);
      if (body) {
        const emptyLabel = rows.length
          ? ''
          : (options.skipActiveAuditFilter === true
            ? 'No scans yet'
            : (Array.isArray(scans) && scans.length ? 'No scans match the active dealer / audit filter' : 'No scans yet'));
        const previewRows = rows.slice(0, 5);
        body.innerHTML = previewRows.length
          ? previewRows.map((scan, index) => {
            try {
              return scanStreamRow(scan);
            } catch (rowError) {
              console.warn('[DASHBOARD] stream row render failed', {
                index,
                message: rowError.message
              });
              return safeScanStreamRow(scan);
            }
          }).join('')
          : `<tr><td colspan="6" class="muted">${escapeHtml(emptyLabel)}</td></tr>`;
      }
      if (!rows.length && Array.isArray(merged) && merged.length && options.skipActiveAuditFilter !== true) {
        console.warn('[DASHBOARD] stream filtered to zero rows', {
          activeDealer: dashboardScopeDealerCode(),
          activeAuditId: state.activeAudit && state.activeAudit.auditId ? String(state.activeAudit.auditId).trim() : '',
          inputRows: merged.length
        });
      }
      try {
        enhanceCoreTables();
      } catch (enhanceError) {
        console.warn('[DASHBOARD] stream enhance failed', enhanceError.message);
      }
      return rows;
    } catch (error) {
      console.warn('[DASHBOARD] stream render failed', error.message);
      state.scanStreamRecords = [];
      renderDashboardQuickOverview(state.dashboardStats || {}, []);
      renderDashboardTopBins([]);
      if (body) body.innerHTML = '<tr><td colspan="6" class="muted">No scans yet</td></tr>';
      return [];
    }
  }

  function dashboardBinLabel(scan = {}) {
    const bin = String(scan.binLocation || scan.bin || '').trim();
    return bin ? bin.toUpperCase() : 'UNASSIGNED';
  }

  function renderDashboardTopBins(scans = []) {
    const body = $('#topBinsRows');
    if (!body) return [];
    if (Array.isArray(scans) && scans.length && scans[0]?.binLocation !== undefined && scans[0]?.quantity !== undefined) {
      const rows = scans.slice(0, 5).map(row => ({ bin: row.binLocation, count: Number(row.quantity || 0), percentage: Number(row.percentage || 0) }));
      if (!rows.length) { body.innerHTML = '<div class="dashboard-top-bins-empty">No bins yet</div>'; return rows; }
      const max = Math.max(1, ...rows.map(row => row.count));
      body.innerHTML = rows.map(row => {
        const width = row.percentage || Math.max(1, Math.round(row.count / max * 100));
        return `<div class="dashboard-top-bin-row"><strong class="dashboard-top-bin-label">${escapeHtml(row.bin)}</strong><div class="dashboard-top-bin-count">${wholeNumber(row.count)}</div><div class="dashboard-top-bin-copy"><div class="dashboard-top-bin-track"><span class="dashboard-top-bin-bar" style="width: ${width}%"></span></div></div><div class="dashboard-top-bin-percent">${row.percentage ? `${row.percentage}%` : `${width}%`}</div></div>`;
      }).join('');
      return rows;
    }
    const records = Array.isArray(scans) ? scans : [];
    const counts = new Map();
    records.forEach((scan) => {
      const bin = dashboardBinLabel(scan);
      const quantity = Math.abs(Number(scanQuantity(scan, 0)) || 0);
      if (quantity > 0) counts.set(bin, (counts.get(bin) || 0) + quantity);
    });
    const rows = Array.from(counts.entries())
      .map(([bin, count]) => ({ bin, count }))
      .sort((a, b) => Number(b.count || 0) - Number(a.count || 0) || String(a.bin).localeCompare(String(b.bin), undefined, { numeric: true, sensitivity: 'base' }))
      .slice(0, 5);
    if (!rows.length) {
      body.innerHTML = '<div class="dashboard-top-bins-empty">No bins yet</div>';
      return rows;
    }
    const max = Math.max(1, ...rows.map((row) => Number(row.count || 0)));
    body.innerHTML = rows.map((row) => {
      const width = Math.max(1, Math.round((Number(row.count || 0) / max) * 100));
      return `
        <div class="dashboard-top-bin-row">
          <strong class="dashboard-top-bin-label">${escapeHtml(row.bin)}</strong>
          <div class="dashboard-top-bin-count">${wholeNumber(row.count || 0)}</div>
          <div class="dashboard-top-bin-copy">
            <div class="dashboard-top-bin-track">
              <span class="dashboard-top-bin-bar" style="width: ${width}%"></span>
            </div>
          </div>
          <div class="dashboard-top-bin-percent">${width}%</div>
        </div>
      `;
    }).join('');
    return rows;
  }

  function groupSummaryNumber(value) {
    return Number(value || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 });
  }

  function groupSummaryValue(value) {
    return Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function dashboardProductGroupSearch() {
    return String($('#productGroupSearch')?.value || '').trim().toUpperCase();
  }

  function productGroupSummaryValue(item = {}, primary, fallback) {
    return item[primary] !== undefined && item[primary] !== null ? item[primary] : item[fallback];
  }

  function productGroupKey(productGroup = '', partSubGroup = '') {
    return `${String(productGroup || 'OTHERS').trim().toUpperCase()}::${String(partSubGroup || 'GENERAL').trim().toUpperCase()}`;
  }

  function renderProductGroupSummary(options = {}) {
    const loading = options === true || options.loading === true;
    const body = $('#productGroupSummaryRows');
    if (loading) {
      if (body) {
        body.innerHTML = Array.from({ length: 4 }, () => '<tr class="dashboard-skeleton-row"><td colspan="7"><span></span></td></tr>').join('');
      }
      setText('productGroupSummaryCount', 'Loading...');
      enhanceCoreTables();
      return;
    }

    const search = dashboardProductGroupSearch();
    const selectedKey = state.selectedProductGroupSummary
      ? productGroupKey(state.selectedProductGroupSummary.productGroup, state.selectedProductGroupSummary.partSubGroup)
      : '';
    const allRows = (Array.isArray(state.dashboardProductGroupRows) ? state.dashboardProductGroupRows : []).slice().sort((a, b) => {
      const qtyA = Number(productGroupSummaryValue(a, 'totalQuantity', 'qty') || 0);
      const qtyB = Number(productGroupSummaryValue(b, 'totalQuantity', 'qty') || 0);
      return qtyB - qtyA;
    });
    const rows = search
      ? allRows.filter((item) => `${item.productGroup || ''} ${item.partSubGroup || item.productSubGroup || ''}`.toUpperCase().includes(search))
      : allRows;
    if (body) { // This is a duplicate line
      body.innerHTML = rows.length ? rows.map((item) => {
        const totalScans = productGroupSummaryValue(item, 'totalScans', 'scanCount');
        const totalQuantity = productGroupSummaryValue(item, 'totalQuantity', 'qty');
        const productGroup = item.productGroup || 'OTHERS';
        const partSubGroup = item.partSubGroup || item.productSubGroup || 'GENERAL';
        const rowKey = productGroupKey(productGroup, partSubGroup);
        return `
          <tr class="${rowKey === selectedKey ? 'selected' : ''}">
            <td><button class="btn light product-group-detail-link" type="button" data-product-group="${escapeHtml(productGroup)}" data-part-sub-group="${escapeHtml(partSubGroup)}">${escapeHtml(productGroup)}</button></td>
            <td><button class="btn light product-group-detail-link" type="button" data-product-group="${escapeHtml(productGroup)}" data-part-sub-group="${escapeHtml(partSubGroup)}">${escapeHtml(partSubGroup)}</button></td>
            <td class="number-cell">${escapeHtml(groupSummaryNumber(totalScans))}</td>
            <td class="number-cell">${escapeHtml(groupSummaryNumber(totalQuantity))}</td>
            <td class="number-cell">${escapeHtml(groupSummaryNumber(item.uniqueParts || 0))}</td>
            <td class="number-cell">${escapeHtml(groupSummaryValue(item.totalDlcValue || 0))}</td>
            <td class="number-cell">${escapeHtml(groupSummaryValue(item.totalMrpValue || 0))}</td>
          </tr>
        `;
      }).join('') : '<tr><td colspan="7" class="muted">No product group data found</td></tr>';
    }
    setText('productGroupSummaryCount', `${rows.length} of ${allRows.length} groups`);
    enhanceCoreTables();
  }

  function clearProductGroupSummaryState() {
    state.dashboardProductGroupRows = [];
    state.dashboardProductGroupLoadedAt = 0;
    state.selectedProductGroupSummary = null;
    state.productGroupDetailRows = [];
    state.productGroupDetailTotals = null;
    renderProductGroupSummary();
    renderProductGroupDetails({ rows: [], totals: {} });
  }

  function setProductGroupSummaryLoading() {
    state.selectedProductGroupSummary = null;
    state.productGroupDetailRows = [];
    state.productGroupDetailTotals = null;
    renderProductGroupSummary({ loading: true });
    renderProductGroupDetails({ rows: [], totals: {} });
  }

  async function loadDashboardProductGroupSummary(options = {}) {
    const force = options.force === true;
    const scopeKey = dashboardViewScopeKey();
    const cached = state.dashboardProductGroupCache.get(scopeKey);
    if (!force && cached && Date.now() - cached.savedAt < 300000) {
      state.dashboardProductGroupRows = cached.rows;
      state.dashboardProductGroupLoadedAt = cached.savedAt;
      state.dashboardProductGroupScopeKey = scopeKey;
      renderProductGroupSummary();
      return cached.rows;
    }
    if (state.dashboardProductGroupLoadPromise && !force && state.dashboardProductGroupLoadScopeKey === scopeKey) return state.dashboardProductGroupLoadPromise;
    if (state.dashboardProductGroupAbortController) state.dashboardProductGroupAbortController.abort();
    const requestId = (state.dashboardProductGroupLoadRequestId || 0) + 1;
    state.dashboardProductGroupLoadRequestId = requestId;
    state.dashboardProductGroupLoadScopeKey = scopeKey;
    const controller = new AbortController();
    state.dashboardProductGroupAbortController = controller;
    state.dashboardProductGroupLoadPromise = (async () => {
      try {
        const signal = options.signal || controller.signal;
        const query = dashboardQueryString({ forceRefresh: force });
        const data = await api(`/api/scans/dashboard/product-group-summary${query ? `?${query}` : ''}`, { signal });
        if (state.dashboardProductGroupLoadRequestId !== requestId || dashboardViewScopeKey() !== scopeKey) return state.dashboardProductGroupRows;
        state.dashboardProductGroupRows = Array.isArray(data.rows) ? data.rows : [];
        state.dashboardProductGroupLoadedAt = Date.now();
        state.dashboardProductGroupScopeKey = scopeKey;
        state.dashboardProductGroupCache.set(scopeKey, { rows: state.dashboardProductGroupRows, savedAt: state.dashboardProductGroupLoadedAt });
        while (state.dashboardProductGroupCache.size > 8) state.dashboardProductGroupCache.delete(state.dashboardProductGroupCache.keys().next().value);
        renderProductGroupSummary();
        return state.dashboardProductGroupRows;
      } catch (error) {
        if (error && error.name === 'AbortError') return state.dashboardProductGroupRows;
        throw error;
      }
    })();
    try {
      return await state.dashboardProductGroupLoadPromise;
    } finally {
      if (state.dashboardProductGroupLoadRequestId === requestId) {
        state.dashboardProductGroupLoadPromise = null;
        state.dashboardProductGroupAbortController = null;
      }
    }
  }

  function renderProductGroupDetails(data = {}) {
    const panel = $('#productGroupDetailPanel');
    const body = $('#productGroupDetailRows');
    if (!panel || !body) return;
    const selected = state.selectedProductGroupSummary;
    if (!selected) {
      panel.hidden = true;
      return;
    }
    const rows = data.rows || state.productGroupDetailRows || [];
    const totals = data.totals || state.productGroupDetailTotals || {};
    panel.hidden = false;
    setText('productGroupDetailTitle', `${selected.productGroup} / ${selected.partSubGroup}`);
    setText('productGroupDetailTotals', `Parts ${groupSummaryNumber(totals.partCount || rows.length)} | Qty ${groupSummaryNumber(totals.totalQty || 0)} | DLC Value ${groupSummaryValue(totals.totalDlcValue || 0)} | MRP Reference ${groupSummaryValue(totals.totalMrpValue || 0)}`);
    body.innerHTML = rows.length ? rows.map((row) => `
      <tr>
        <td>${partLink(row.partNumber)}</td>
        <td>${escapeHtml(row.partDescription || '')}</td>
        <td class="number-cell">${escapeHtml(groupSummaryNumber(row.qty || 0))}</td>
        <td>${escapeHtml(row.binLocation || '')}</td>
        <td class="number-cell">${escapeHtml(groupSummaryValue(row.dlc || 0))}</td>
        <td class="number-cell">${escapeHtml(groupSummaryValue(row.dlcTotal || 0))}</td>
        <td class="number-cell">${escapeHtml(groupSummaryValue(row.mrp || 0))}</td>
        <td class="number-cell">${escapeHtml(groupSummaryValue(row.mrpTotal || 0))}</td>
      </tr>
    `).join('') + `
      <tr class="summary-total-row">
        <td colspan="2">Total</td>
        <td class="number-cell">${escapeHtml(groupSummaryNumber(totals.totalQty || 0))}</td>
        <td>${escapeHtml(groupSummaryNumber(totals.partCount || rows.length))} parts</td>
        <td></td>
        <td class="number-cell">${escapeHtml(groupSummaryValue(totals.totalDlcValue || 0))}</td>
        <td></td>
        <td class="number-cell">${escapeHtml(groupSummaryValue(totals.totalMrpValue || 0))}</td>
      </tr>
    ` : '<tr><td colspan="8" class="muted">No parts found for this group</td></tr>';
  }

  async function loadProductGroupDetails(productGroup, partSubGroup) {
    state.selectedProductGroupSummary = { productGroup: productGroup || 'OTHERS', partSubGroup: partSubGroup || 'GENERAL' };
    state.productGroupDetailRows = [];
    state.productGroupDetailTotals = null;
    renderProductGroupSummary();
    renderProductGroupDetails({ rows: [], totals: {} });
    const query = new URLSearchParams({
      productGroup: state.selectedProductGroupSummary.productGroup,
      partSubGroup: state.selectedProductGroupSummary.partSubGroup
    });
    appendDashboardScopeQuery(query);
    const data = await api(`/api/scans/dashboard/product-group-summary/details?${query.toString()}`);
    state.productGroupDetailRows = data.rows || [];
    state.productGroupDetailTotals = data.totals || null;
    renderProductGroupDetails(data);
  }

  async function exportProductGroupSummary() {
    const query = new URLSearchParams();
    const search = dashboardProductGroupSearch();
    if (search) query.set('q', search);
    appendDashboardScopeQuery(query);
    await downloadGet(`/api/scans/dashboard/product-group-summary/export${query.toString() ? `?${query.toString()}` : ''}`, 'Daksh_Product_Group_Summary.xlsx');
  }

  async function exportProductGroupDetails() {
    const selected = state.selectedProductGroupSummary;
    if (!selected) return toast('Click a product group first', 'error');
    const query = new URLSearchParams({
      productGroup: selected.productGroup,
      partSubGroup: selected.partSubGroup,
      format: 'excel'
    });
    appendDashboardScopeQuery(query);
    await downloadGet(`/api/scans/dashboard/product-group-summary/details?${query.toString()}`, `Daksh_${selected.productGroup.replace(/[^a-z0-9]+/gi, '_')}_Parts.xlsx`);
  }

  let scanDashboardRefreshTimer = null;
  function scheduleDashboardRefreshAfterScan() {
    // Keep the current figures on screen while scans continue. The existing
    // five-minute freshness checks and the manual Refresh button perform the
    // next aggregate; a scan must not trigger a forced dashboard calculation.
    if (scanDashboardRefreshTimer) clearTimeout(scanDashboardRefreshTimer);
    scanDashboardRefreshTimer = null;
    if (state.dashboardLoaded) updateDashboardRefreshMeta('A scan was saved; figures refresh within five minutes.');
  }

  async function handleNewScan(scan = {}, options = {}) {
    if (String(scan.scanType || scan.type || '').trim().toUpperCase() === 'VERIFICATION') return;
    if (!activeAuditMatchesScan(scan)) {
      return;
    }
    const realtimeId = scan.scanId || scan.uniqueScanId || scan._id || scan.syncKey || '';
    if (realtimeId) {
      if (state.recentRealtimeScanIds.has(realtimeId)) return;
      state.recentRealtimeScanIds.add(realtimeId);
      setTimeout(() => state.recentRealtimeScanIds.delete(realtimeId), 15000);
    }
    state.lastRealtimeAt = Date.now();
    if (options.showSuccess === true) showScanPopup(scan);
    prependScanHistory(scan);
    // The scan history gets the committed row immediately. Refresh dashboard
    // totals after a short quiet period so aggregate queries never hold up save.
    scheduleDashboardRefreshAfterScan();
  }

  function setDashboardLoading(loading) {
    const dashboard = $('#dashboard');
    if (dashboard) dashboard.setAttribute('aria-busy', loading ? 'true' : 'false');
    document.body.classList.toggle('app-booting', Boolean(loading));
  }

  function invalidateDashboardScope() {
    state.dashboardLoadRequestId = (state.dashboardLoadRequestId || 0) + 1;
    state.dashboardAbortController?.abort();
    state.dashboardTopBinsAbortController?.abort();
    state.dashboardLoadPromise = null;
    state.dashboardLoadScopeKey = '';
    state.dashboardAbortController = null;
    state.dashboardTopBinsAbortController = null;
    state.dashboardLoaded = false;
    state.dashboardLoadedScopeKey = '';
    state.dashboardLastLoadedAt = 0;
    setDashboardRefreshState(false);
    setDashboardLoading(false);
    updateDashboardRefreshMeta('');
  }

  let dashboardAnalysisCategories = null;
  let dashboardAnalysisMode = 'quantity';

  function dashboardReconciliationCategory(row = {}) {
    const system = Number(row.dmsStock || row.systemQty || 0);
    const physical = Number(row.actualStock ?? row.physicalStock ?? 0);
    if (system > 0 && physical <= 0) return 'pending';
    if (physical > system) return 'excess';
    if (system > 0 && physical < system) return 'shortage';
    if (system > 0 && physical === system) return 'matched';
    return '';
  }

  function dashboardDrilldownLabel(category = '') {
    return ({ matched: 'Matched', shortage: 'Shortage', excess: 'Excess', pending: 'Pending' })[category] || '';
  }

  function openDashboardReconciliationDrilldown(category = '') {
    const label = dashboardDrilldownLabel(category);
    if (!label || !reconciliationFunctionAllowed('recon-final-summary')) {
      toast('Reconciliation report access is required.', 'error');
      return;
    }
    const dealerCode = dashboardScopeDealerCode();
    if (!dealerCode || dealerCode === '__NO_DEALER_SELECTED__') {
      toast('Select a dealer before opening reconciliation details.', 'error');
      return;
    }
    state.reconDashboardDrilldown = category;
    const dealerSelect = $('#reconDealer');
    if (dealerSelect) dealerSelect.value = dealerCode;
    syncReconDealer(dealerCode);
    const reconWasLoaded = state.reconLoaded;
    openView('reconciliation');
    if (reconWasLoaded) loadReconciliation({ drilldown: category }).catch((error) => toast(error.message, 'error'));
  }

  function renderDashboardAnalysis() {
    const chart = $('#dashboardReconciliationBars');
    const summary = $('#dashboardReconciliationSummary');
    if (!chart || !summary) return;
    chart.replaceChildren();
    summary.replaceChildren();
    if (!dashboardAnalysisCategories) return;
    const categories = dashboardAnalysisCategories;
    const measure = (item) => dashboardAnalysisMode === 'value' ? item.value : item.parts;
    const max = Math.max(1, ...categories.map(measure));
    categories.forEach((item) => {
      const bar = document.createElement('button');
      bar.type = 'button';
      bar.className = `dashboard-analysis-category is-${item.key}`;
      bar.dataset.reconciliationCategory = item.key;
      bar.title = `Open ${item.label} reconciliation records`;
      bar.setAttribute('aria-label', `Open ${item.label} reconciliation records`);
      bar.addEventListener('click', () => openDashboardReconciliationDrilldown(item.key));
      const value = document.createElement('strong');
      value.textContent = dashboardAnalysisMode === 'value' ? `₹ ${money2(item.value)}` : wholeNumber(item.parts);
      const track = document.createElement('span');
      track.className = 'dashboard-analysis-column-track';
      const fill = document.createElement('i');
      fill.style.height = `${item.parts || item.value ? Math.max(5, Math.round(measure(item) / max * 100)) : 0}%`;
      track.append(fill);
      const label = document.createElement('b');
      label.textContent = item.label;
      bar.append(value, track, label);
      chart.append(bar);
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `dashboard-analysis-summary-row is-${item.key}`;
      row.dataset.reconciliationCategory = item.key;
      row.title = `Open ${item.label} reconciliation records`;
      row.setAttribute('aria-label', `Open ${item.label} reconciliation records`);
      row.addEventListener('click', () => openDashboardReconciliationDrilldown(item.key));
      const name = document.createElement('span');
      name.textContent = item.label;
      const detail = document.createElement('strong');
      detail.textContent = `${wholeNumber(item.parts)} parts · ${wholeNumber(item.qty)} units`;
      row.append(name, detail);
      summary.append(row);
    });
    const quantityButton = $('#dashboardAnalysisQuantity');
    const valueButton = $('#dashboardAnalysisValue');
    if (quantityButton) quantityButton.setAttribute('aria-pressed', String(dashboardAnalysisMode === 'quantity'));
    if (valueButton) valueButton.setAttribute('aria-pressed', String(dashboardAnalysisMode === 'value'));
  }

  function renderDashboardReconciliation(data) {
    if (data && data.categories) {
      const status = $('#dashboardReconciliationStatus');
      const categories = ['matched', 'shortage', 'excess', 'pending'].map(key => ({
        key,
        label: key[0].toUpperCase() + key.slice(1),
        parts: Number(data[key] || 0),
        qty: Number(data.quantities?.[key] || 0),
        value: Number(data.values?.[key] || 0)
      }));
      if (!Number(data.totalParts || 0)) {
        dashboardAnalysisCategories = null;
        renderDashboardAnalysis();
        if (status) status.textContent = 'No uploaded dealer stock for this dealer and audit.';
        setDashboardKpiValue('dashOpenExceptions', '0');
        ['auditMatched', 'auditShortage', 'auditExcess', 'auditPending'].forEach(id => setText(id, '0'));
        setText('dashboardCompletionPercent', '0%');
        const emptyRing = $('#dashboardCompletionRing');
        if (emptyRing) { emptyRing.style.setProperty('--completion', '0%'); emptyRing.setAttribute('aria-valuenow', '0'); }
        return;
      }
      dashboardAnalysisCategories = categories;
      renderDashboardAnalysis();
      const pending = categories.find(item => item.key === 'pending')?.parts || 0;
      const total = Number(data.totalParts || 0);
      // A part is complete once it has a physical count, even when its count
      // differs from the uploaded system quantity. Matched-only is a status,
      // not audit completion.
      const completed = Math.max(0, total - pending);
      const completion = total ? completed / total * 100 : 0;
      const ring = $('#dashboardCompletionRing');
      if (ring) { ring.style.setProperty('--completion', `${completion}%`); ring.setAttribute('aria-valuenow', String(Math.round(completion))); }
      setText('dashboardCompletionPercent', `${Math.round(completion)}%`);
      categories.forEach(item => setText(`audit${item.key[0].toUpperCase()}${item.key.slice(1)}`, wholeNumber(item.parts)));
      setDashboardKpiValue('dashOpenExceptions', wholeNumber(categories[1].parts + categories[2].parts));
      if (status) status.textContent = `${wholeNumber(total)} part lines compared with uploaded dealer stock. Select a category to open its records.`;
      return;
    }
    const rows = Array.isArray(data?.rows) ? data.rows : [];
    const status = $('#dashboardReconciliationStatus');
    if (!rows.length || Number(data?.summary?.totalPartsUploaded || 0) <= 0) {
      dashboardAnalysisCategories = null;
      renderDashboardAnalysis();
      if (status) status.textContent = 'No uploaded dealer stock for this dealer and audit.';
      setDashboardKpiValue('dashOpenExceptions', '—');
      ['auditMatched', 'auditShortage', 'auditExcess', 'auditPending'].forEach((id) => setText(id, '—'));
      setText('dashboardCompletionPercent', '—');
      const emptyRing = $('#dashboardCompletionRing');
      if (emptyRing) { emptyRing.style.setProperty('--completion', '0%'); emptyRing.setAttribute('aria-valuenow', '0'); }
      return;
    }
    const categories = [
      { key: 'matched', label: 'Matched', parts: 0, qty: 0, value: 0 },
      { key: 'shortage', label: 'Shortage', parts: 0, qty: 0, value: 0 },
      { key: 'excess', label: 'Excess', parts: 0, qty: 0, value: 0 },
      { key: 'pending', label: 'Pending', parts: 0, qty: 0, value: 0 }
    ];
    rows.forEach((row) => {
      const system = Number(row.dmsStock || 0);
      const physical = Number(row.actualStock || 0);
      if (system <= 0 && physical <= 0) return;
      const key = dashboardReconciliationCategory(row);
      const item = categories.find((category) => category.key === key);
      item.parts += 1;
      item.qty += key === 'shortage' || key === 'pending' ? Math.max(0, system - physical) : key === 'excess' ? Math.max(0, physical - system) : physical;
      const dlc = Number(row.dlc ?? row.dlp ?? 0);
      item.value += key === 'shortage' || key === 'pending' ? Number(row.shortageValue ?? (Math.max(0, system - physical) * dlc)) : key === 'excess' ? Number(row.excessValue ?? (Math.max(0, physical - system) * dlc)) : Number(row.actualStockValue ?? (physical * dlc));
    });
    dashboardAnalysisCategories = categories;
    renderDashboardAnalysis();
    const total = categories.reduce((sum, item) => sum + item.parts, 0);
    const pending = categories.find((item) => item.key === 'pending')?.parts || 0;
    const completed = Math.max(0, total - pending);
    const completion = total ? completed / total * 100 : 0;
    const ring = $('#dashboardCompletionRing');
    if (ring) { ring.style.setProperty('--completion', `${completion}%`); ring.setAttribute('aria-valuenow', String(Math.round(completion))); }
    setText('dashboardCompletionPercent', `${Math.round(completion)}%`);
    categories.forEach((item) => setText(`audit${item.key[0].toUpperCase()}${item.key.slice(1)}`, wholeNumber(item.parts)));
    setDashboardKpiValue('dashOpenExceptions', wholeNumber(categories[1].parts + categories[2].parts));
    if (status) status.textContent = `${wholeNumber(total)} part lines compared with the uploaded dealer stock. Select a category to open its records.`;
  }

  function renderDashboardEntrySources(data) {
    const root = $('#dashboardEntrySourceDistribution');
    if (!root) return;
    root.replaceChildren();
    if (data?.counts && typeof data.counts === 'object') {
      const labels = { barcode: 'Barcode', manual: 'Manual', excel: 'Excel', ocr: 'OCR', other: 'Others' };
      const total = Number(data.total || 0);
      Object.entries(labels).forEach(([key, label]) => {
        const count = Number(data.counts[key] || 0);
        const percentage = Number(data.percentages?.[key] ?? (total ? Math.round(count / total * 100) : 0));
        if (key === 'ocr' && count === 0) return;
        const row = document.createElement('div');
        const name = document.createElement('strong'); name.textContent = label;
        const track = document.createElement('span'); track.className = 'dashboard-distribution-track';
        const fill = document.createElement('i'); fill.style.width = `${percentage}%`; track.append(fill);
        const value = document.createElement('em'); value.textContent = `${percentage}%`;
        row.append(name, track, value); root.append(row);
      });
      if (!total) root.textContent = 'No scan entries in this audit.';
      return;
    }
    const rows = Array.isArray(data?.rows) ? data.rows : [];
    if (!rows.length || Number(data.totalRows || rows.length) > rows.length) {
      root.textContent = rows.length ? 'Source totals unavailable: scan register exceeds the requested page.' : 'No scan entries in this audit.';
      return;
    }
    const counts = { Barcode: 0, Manual: 0, Excel: 0, OCR: 0, Others: 0 };
    rows.forEach((row) => {
      const source = String(row.scanSourceLabel || row.entrySource || row.source || row.entryMode || row.scanSource || '').toLowerCase();
      const bucket = /ocr|handwrit/.test(source) ? 'OCR' : /excel|upload/.test(source) ? 'Excel' : /manual/.test(source) ? 'Manual' : /barcode|qr|scan/.test(source) ? 'Barcode' : 'Others';
      counts[bucket] += 1;
    });
    const total = rows.length;
    Object.entries(counts).filter(([key, count]) => key !== 'OCR' || count > 0).forEach(([label, count]) => {
      const row = document.createElement('div');
      const name = document.createElement('strong'); name.textContent = label;
      const track = document.createElement('span'); track.className = 'dashboard-distribution-track';
      const fill = document.createElement('i'); fill.style.width = `${Math.round(count / total * 100)}%`; track.append(fill);
      const value = document.createElement('em'); value.textContent = `${Math.round(count / total * 100)}%`;
      row.append(name, track, value); root.append(row);
    });
  }

  async function loadDashboardStageOneDetails(requestId, controller, options = {}, data = {}) {
    const dealerCode = dashboardScopeDealerCode();
    if (!dealerCode || dealerCode === '__NO_DEALER_SELECTED__') {
      setText('dashboardReconciliationStatus', 'Select a dealer to see reconciliation.');
      setText('dashboardEntrySourceDistribution', 'Select a dealer to see entry sources.');
      setDashboardKpiValue('dashActiveBins', '—');
      return true;
    }
    if (controller.signal.aborted || state.dashboardLoadRequestId !== requestId) return false;
    let refreshFailed = false;
    if (data.reconciliationSummary && cleanDealerCode(data.dealerCode) === cleanDealerCode(dealerCode)) renderDashboardReconciliation(data.reconciliationSummary);
    else if (!options.preserveOnFailure) {
      refreshFailed = true;
      dashboardAnalysisCategories = null; renderDashboardAnalysis();
      setText('dashboardReconciliationStatus', 'Reconciliation details unavailable for this account or audit.');
      setDashboardKpiValue('dashOpenExceptions', '—');
      ['auditMatched', 'auditShortage', 'auditExcess', 'auditPending'].forEach((id) => setText(id, '—'));
      setText('dashboardCompletionPercent', '—');
    } else refreshFailed = true;
    if (Number.isFinite(Number(data.activeBinCount))) setDashboardKpiValue('dashActiveBins', wholeNumber(data.activeBinCount));
    else if (!options.preserveOnFailure) setDashboardKpiValue('dashActiveBins', '—');
    if (data.scanSourceCounts && cleanDealerCode(data.dealerCode) === cleanDealerCode(dealerCode)) renderDashboardEntrySources({
      counts: data.scanSourceCounts, percentages: data.scanSourcePercentages, total: Object.values(data.scanSourceCounts).reduce((sum, count) => sum + Number(count || 0), 0)
    });
    else {
      refreshFailed = true;
      if (!options.preserveOnFailure) setText('dashboardEntrySourceDistribution', 'Entry-source totals unavailable for this account or audit.');
    }
    renderDashboardTopBins(Array.isArray(data.topBins) ? data.topBins : []);
    return !refreshFailed;
  }

  function resetDashboardStageOneLoading() {
    dashboardAnalysisCategories = null;
    renderDashboardAnalysis();
    setText('dashboardReconciliationStatus', 'Loading reconciliation summary…');
    setText('dashboardEntrySourceDistribution', 'Loading entry sources…');
    setDashboardKpiValue('dashActiveBins', '—');
  }

  async function loadDashboard(options = {}) {
    const force = options.force === true;
    const scopedDealerCode = dashboardScopeDealerCode();
    if (!scopedDealerCode || scopedDealerCode === '__NO_DEALER_SELECTED__') {
      if (state.dashboardAbortController) state.dashboardAbortController.abort();
      if (state.dashboardTopBinsAbortController) state.dashboardTopBinsAbortController.abort();
      state.dashboardLoaded = false;
      updateDashboardScopeSummary();
      setDashboardLoading(false);
      setDashboardRefreshState(false);
      setText('dashboardReconciliationStatus', 'Select a dealer to see reconciliation.');
      setText('dashboardEntrySourceDistribution', 'Select a dealer to see entry sources.');
      setDashboardKpiValue('dashActiveBins', '—');
      return null;
    }
    const scopeBaseKey = dashboardViewScopeBaseKey();
    const scopeKey = dashboardViewScopeKey();
    const preserveOnFailure = state.dashboardLoaded && state.dashboardLoadedScopeKey === scopeKey;
    if (state.dashboardLoadPromise && !force && state.dashboardLoadScopeKey === scopeKey) return state.dashboardLoadPromise;
    if (!force && preserveOnFailure && Date.now() - state.dashboardLastLoadedAt < 60000) return null;
    clearTimeout(state.dashboardRefreshTimer);
    state.dashboardRefreshTimer = null;
    if (state.dashboardAbortController) state.dashboardAbortController.abort();
    if (state.dashboardTopBinsAbortController) state.dashboardTopBinsAbortController.abort();
    const requestId = (state.dashboardLoadRequestId || 0) + 1;
    state.dashboardLoadRequestId = requestId;
    const controller = new AbortController();
    const topBinsController = new AbortController();
    state.dashboardAbortController = controller;
    state.dashboardTopBinsAbortController = topBinsController;
    state.dashboardLoadScopeKey = scopeKey;
    let dashboardSucceeded = false;
    setDashboardRefreshState(true);
    updateDashboardScopeSummary();
    if (!preserveOnFailure) {
      state.dashboardStats = {};
      if (typeof resetDashboardStageOneLoading === 'function') resetDashboardStageOneLoading();
      setDashboardLoading(true);
    }
    state.dashboardLoadPromise = (async () => {
      try {
        const query = dashboardQueryString({ forceRefresh: force });
        loadHealth()
          .then((health) => {
            if (state.dashboardLoadRequestId !== requestId) return null;
            applyServerInfo(health);
            updateSyncBadges(health);
            updateDashboardHealth(health);
            return health;
          })
          .catch((error) => {
            if (state.dashboardLoadRequestId !== requestId) return null;
            if (error && error.name !== 'AbortError') {
              updateDashboardHealth({ server: 'offline', db: 'disconnected', storageStatus: 'unavailable' });
              console.warn('[DASHBOARD] health load failed', error.message);
            }
            return null;
          });
        const data = await api(`/api/scans/dashboard${query ? `?${query}` : ''}`, { signal: controller.signal });
        if (state.dashboardLoadRequestId !== requestId || dashboardViewScopeBaseKey() !== scopeBaseKey) return null;
        const hasCoreStats = data.stats && ['totalUniqueScannedParts', 'totalScanRecords', 'totalScannedQuantity', 'systemStockValue', 'actualStockValueDLC']
          .some((key) => Object.prototype.hasOwnProperty.call(data.stats, key));
        if (data.success !== true || !data.stats || typeof data.stats !== 'object' || !hasCoreStats) {
          throw new Error(data.message || 'Dashboard response is missing summary data.');
        }
        if (data.activeAudit && data.activeAudit.dealerCode) {
          state.activeAudit = data.activeAudit;
          updateActiveAuditUi();
        }
        updateDashboardScopeSummary();
        const stats = { ...(preserveOnFailure ? state.dashboardStats || {} : {}), ...data.stats };
        state.dashboardStats = stats;
        updateDashboardCards(stats);
        try {
          const recent = Array.isArray(data.recent) ? data.recent : [];
          if (state.dashboardLoadRequestId !== requestId || dashboardViewScopeBaseKey() !== scopeBaseKey) return null;
          const hasFreshRecent = Array.isArray(recent) && (recent.length > 0 || !preserveOnFailure || Number(stats.totalScanRecords || 0) === 0);
          const rows = hasFreshRecent
            ? renderScanStream(recent, { skipActiveAuditFilter: true })
            : state.scanStreamRecords || [];
          if (!hasFreshRecent && !preserveOnFailure) renderScanStream([]);
          if (!rows.length && Array.isArray(recent) && recent.length) {
            console.warn('[DASHBOARD] server returned recent scans but none rendered', {
              dealerCode: data.dealerCode || '',
              auditId: data.auditId || '',
              recentCount: recent.length
            });
          }
        } catch (error) {
          if (state.dashboardLoadRequestId !== requestId) return null;
          if (error && error.name !== 'AbortError') {
            console.warn('[DASHBOARD] recent stream load failed', error.message);
            if (!preserveOnFailure) renderScanStream([]);
          }
        }
        if (state.dashboardLoadRequestId !== requestId || dashboardViewScopeBaseKey() !== scopeBaseKey) return null;
        let detailsSucceeded = true;
        if (typeof loadDashboardStageOneDetails === 'function') {
          detailsSucceeded = await loadDashboardStageOneDetails(requestId, controller, { preserveOnFailure }, data);
        }
        if (state.dashboardLoadRequestId !== requestId || dashboardViewScopeBaseKey() !== scopeBaseKey) return null;
        state.dashboardLoaded = true;
        state.dashboardLoadedScopeKey = dashboardViewScopeKey();
        state.dashboardLastLoadedAt = Date.now();
        // Keep the reconciliation overview on the identical whole-audit valuation when refreshed here.
        const reconSummary = state.reconValuationSummary;
        if (reconSummary && data.range === 'audit' && cleanDealerCode(data.dealerCode) === cleanDealerCode(activeReconDealer())
          && cleanDealerCode(reconSummary.dealerCode) === cleanDealerCode(data.dealerCode)
          && clean(reconSummary.auditId) === clean(data.auditId)) {
          state.reconDashboardStats = stats;
          setReconciliationSummary(reconSummary, stats, state.reconRows.length);
        }
        dashboardSucceeded = true;
        updateDashboardRefreshMeta(detailsSucceeded ? '' : (preserveOnFailure ? 'Some details did not refresh; showing saved values.' : 'Some dashboard details could not be refreshed.'));
        return data;
      } catch (error) {
        if (controller.signal.aborted || state.dashboardLoadRequestId !== requestId) return null;
        if (error && error.name === 'AbortError') return null;
        if (preserveOnFailure) {
          updateDashboardRefreshMeta('Refresh failed; showing last successful data.');
          console.warn('[DASHBOARD] refresh failed; retaining last successful data', error.message);
          return null;
        }
        updateDashboardRefreshMeta('Dashboard refresh failed.');
        throw error;
      }
    })();
    try {
      return await state.dashboardLoadPromise;
    } finally {
      controller.abort();
      if (!dashboardSucceeded) topBinsController.abort();
      if (state.dashboardLoadRequestId === requestId) {
        state.dashboardLoadPromise = null;
        state.dashboardAbortController = null;
        state.dashboardLoadScopeKey = '';
        if (!dashboardSucceeded && state.dashboardTopBinsAbortController === topBinsController) {
          state.dashboardTopBinsAbortController = null;
        }
        setDashboardLoading(false);
        setDashboardRefreshState(false);
      }
    }
  }

  function syncScanDealerScope(dealerCode, sourceSelect = null) {
    const cleanCode = cleanDealerCode(dealerCode || '');
    if (cleanCode) {
      $$('#scan select[name="dealerCode"].dealerSelect').forEach((select) => {
        if (select !== sourceSelect) setDealerSelectValue(select, cleanCode);
      });
    }
    const dashboardDealer = $('#dashboardDealerSelect');
    if (dashboardDealer && dashboardDealer !== sourceSelect && cleanCode && cleanCode !== 'ALL') {
      setDealerSelectValue(dashboardDealer, cleanCode);
      syncDealerSelectDisplay(dashboardDealer);
      state.dashboardDealerCode = cleanCode;
    }
    const reportDealer = $('[name="dealerCode"]', $('#reportFilters'));
    if (reportDealer && reportDealer !== sourceSelect && cleanCode) {
      setDealerSelectValue(reportDealer, cleanCode, 'all');
      syncDealerSelectDisplay(reportDealer);
    }
  }

  async function loadScanHistory() {
    const params = scanHistoryQueryParams();
    const query = params.toString();
    const requestId = `${Date.now()}:${Math.random()}`;
    state.scanHistoryAbortController?.abort('superseded-scan-history');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    state.scanHistoryAbortController = controller;
    state.scanHistoryLoadRequestId = requestId;
    let data;
    try {
      data = await api(`/api/scans/history?${query}`, { signal: controller?.signal, timeoutMs: 12000 });
    } catch (error) {
      if (controller?.signal.aborted) return;
      throw error;
    }
    if (!data || state.scanHistoryLoadRequestId !== requestId || controller?.signal.aborted) return;
    const records = sortScanHistoryRecords(mergeScanHistoryRecords(data.records || []));
    state.scanHistoryRecords = records;
    state.scanHistoryPagination = data.pagination || {};
    setText('scanHistoryPageInfo', `Page ${state.scanHistoryPage || 1} of ${data.pagination?.totalPages || 1}`);
    if ($('#scanHistoryPrev')) $('#scanHistoryPrev').disabled = (state.scanHistoryPage || 1) <= 1;
    if ($('#scanHistoryNext')) $('#scanHistoryNext').disabled = (state.scanHistoryPage || 1) >= (data.pagination?.totalPages || 1);
    const summary = scanHistorySummary(records, data.summary || {});
    state.scanHistorySummary = { ...(data.summary || {}), ...summary };
    renderScanHistoryRecords(records, state.scanHistorySummary);
    enhanceCoreTables();
    if (state.scanHistoryAbortController === controller) state.scanHistoryAbortController = null;
  }

  function canEditScanDetails(scan = {}) {
    return Boolean(scan && canModifyScanHistory() && scan.isDeleted !== true);
  }

  function canModifyScanHistory() {
    return Boolean(state.user && (isAdminUser() || normalizeUiRole(state.user.role) === 'audit_user'));
  }

  function scanHistoryRecord(scanId = '') {
    const targetId = cleanId(scanId);
    if (!targetId) return null;
    return (state.scanHistoryRecords || []).find((scan) => {
      const id = scanHistoryRecordId(scan);
      return id === targetId
        || cleanId(scan.scanId || scan.uniqueScanId || scan._id || '') === targetId
        || cleanId(scan.syncKey || '') === targetId
        || cleanId(scan.localId || '') === targetId;
    }) || null;
  }

  function closeScanEditModal() {
    $('#scanEditModal')?.classList.add('hidden');
    $('#scanEditForm')?.reset();
    const message = $('#scanEditMessage');
    if (message) {
      message.className = 'form-message';
      message.textContent = '';
    }
  }

  function scanHistoryDeleteReference(scanId = '') {
    const id = cleanId(scanId);
    return {
      id,
      scanId: id,
      uniqueScanId: id,
      localId: id,
      _id: id
    };
  }

  function openDeleteModal(message = 'Are you sure you want to delete this scan?') {
    const modal = $('#deleteModal');
    if (!modal) return Promise.resolve(window.confirm(message));
    const title = $('#deleteModalTitle');
    const text = $('#deleteModalText');
    if (deleteModalResolver) {
      deleteModalResolver(false);
      deleteModalResolver = null;
    }
    if (title) title.textContent = 'Confirm Delete';
    if (text) text.textContent = message;
    deleteModalDetails = { reason: '', remarks: '' };
    if ($('#deleteReasonInput')) $('#deleteReasonInput').value = '';
    if ($('#deleteRemarksInput')) $('#deleteRemarksInput').value = '';
    modal.classList.remove('hidden');
    return new Promise((resolve) => {
      deleteModalResolver = resolve;
      $('#cancelDeleteButton')?.focus();
    });
  }

  function closeDeleteModal(confirmed = false) {
    if (confirmed) {
      const reason = clean($('#deleteReasonInput')?.value || '');
      const remarks = clean($('#deleteRemarksInput')?.value || '');
      if (!reason) {
        toast('Select a deletion reason.', 'error');
        $('#deleteReasonInput')?.focus();
        return;
      }
      if (reason.toLowerCase() === 'other' && !remarks) {
        toast('Remarks are required when the reason is Other.', 'error');
        $('#deleteRemarksInput')?.focus();
        return;
      }
      deleteModalDetails = { reason, remarks };
    } else {
      deleteModalDetails = { reason: '', remarks: '' };
    }
    const modal = $('#deleteModal');
    if (modal) modal.classList.add('hidden');
    const resolve = deleteModalResolver;
    deleteModalResolver = null;
    if (resolve) resolve(confirmed);
  }

  function confirmDeleteAction(message = 'Are you sure you want to delete this scan?') {
    return openDeleteModal(message);
  }

  function lastDeleteDetails() {
    return { ...deleteModalDetails };
  }

  function deleteFailureError(error) {
    return new Error(error?.data?.message || error?.message || 'Unable to delete scan. Please try again.');
  }

  function setScanEditReason(form, reason = '') {
    const selected = String(reason || '').trim();
    if (form?.elements.reason) form.elements.reason.value = selected;
    $$('#scanEditReasonList input[data-scan-edit-reason]').forEach((input) => {
      input.checked = input.value === selected;
    });
    const placeholder = $('#scanEditReasonPlaceholder');
    if (placeholder) placeholder.hidden = Boolean(selected);
  }

  function openScanEditModal(scanId = '', focusField = 'partNumber') {
    const scan = scanHistoryRecord(scanId);
    if (!scan) throw new Error('Scan record not found');
    const form = $('#scanEditForm');
    if (!form) throw new Error('Scan edit form is unavailable');
    const scanType = String(scan.scanType || scan.type || '').trim().toUpperCase();
    const identity = scanHistoryRecordIdentity(scan);
    form.dataset.scanIdentity = JSON.stringify({
      ...identity,
      originalPartNumber: scan.partNumber || scan.part || scan.normalizedPartNumber || '',
      originalQuantity: scanQuantity(scan, 1),
      originalBinLocation: scan.binLocation || scan.bin || '',
      originalScanType: scanType,
      partNumber: scan.partNumber || scan.part || scan.normalizedPartNumber || '',
      quantity: scanQuantity(scan, 1),
      binLocation: scan.binLocation || scan.bin || '',
      scanType,
      dealerCode: scan.dealerCode || '',
      timestamp: scan.timestamp || scan.createdAt || ''
    });
    form.elements.scanId.value = identity.id || identity.scanId || identity.uniqueScanId || scanId;
    form.elements.partNumber.value = scan.partNumber || scan.part || scan.normalizedPartNumber || '';
    form.elements.quantity.value = scanQuantity(scan, 1);
    form.elements.mrp.value = scan.displayMRP ?? scan.currentCatalogueMRP ?? scan.valuationMRP ?? 0;
    form.elements.dlc.value = scan.currentCatalogueDLC ?? 0;
    form.elements.binLocation.value = scan.binLocation || scan.bin || '';
    form.elements.scanType.value = ['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE'].includes(scanType) ? scanType : 'INWARD';
    setScanEditReason(form, focusField === 'binLocation' ? 'Wrong bin' : '');
    if (form.elements.remarks) form.elements.remarks.value = '';
    ['partNumber', 'quantity', 'mrp', 'dlc', 'scanType'].forEach((name) => {
      form.elements[name].disabled = focusField === 'binLocation';
    });
    form.elements.binLocation.disabled = false;
    form.elements.binLocation.required = ['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE'].includes(scanType);
    const title = $('#scanEditTitle');
    if (title) {
      title.textContent = focusField === 'binLocation'
        ? 'Edit Bin Location'
        : focusField === 'quantity' ? 'Edit Part Quantity' : 'Edit Scanned Part';
    }
    const message = $('#scanEditMessage');
    if (message) {
      message.className = 'form-message';
      message.textContent = scanType === 'FITTED'
        ? 'Fitted rows remain assigned to the vehicle.'
        : scanType === 'INWARD' && focusField === 'quantity'
          ? 'Enter the corrected quantity and select a reason. The change is saved with a full audit record.'
          : '';
    }
    $('#scanEditModal')?.classList.remove('hidden');
    setTimeout(() => form.elements[focusField]?.focus(), 0);
  }

  function scanHistoryDisplayQuantity(scan = {}) {
    return String(scan.scanType || scan.type || '').toUpperCase() === 'INWARD'
      && scan.remainingQty !== undefined && scan.remainingQty !== null
      ? Math.max(0, Number(scan.remainingQty) || 0) : scanQuantity(scan, 0);
  }

  function scanHistoryRow(scan = {}, index = 0) {
    const id = scanHistoryRecordId(scan);
    const partNumber = scan.partNumber || scan.part || scan.normalizedPartNumber || '';
    const partDescription = scan.partDescription || scan.partName || scan.description || partNumber || '-';
    const rowMrp = scan.displayMRP ?? scan.currentCatalogueMRP ?? scan.valuationMRP ?? scan.mrp ?? 0;
    const rowDlc = scan.currentCatalogueDLC ?? scan.dlc ?? 0;
    const displayQty = scanHistoryDisplayQuantity(scan);
    const totalQty = String(scan.scanType || scan.type || '').toUpperCase() === 'INWARD'
      ? displayQty : scan.totalQty ?? scan.totalQuantity ?? scanHistoryQuantity(scan, 1);
    const canEditDetails = canEditScanDetails(scan);
    const scanType = String(scan.scanType || scan.type || '').toUpperCase();
    const editBinOption = canEditDetails && ['INWARD', 'OUTWARD', 'DAMAGE'].includes(scanType)
      ? '<option value="edit-bin">Edit Bin Location</option>'
      : '';
    const outwardOption = isAdminUser() && canEditDetails && scanType === 'INWARD'
      ? '<option value="mark-outward">Mark Outward</option>'
      : '';
    const editOption = canEditDetails
      ? `${editBinOption}${outwardOption}<option value="edit-qty">Edit Quantity</option><option value="edit">Edit Part Details</option>`
      : '';
    const fittedPending = String(scan.scanType || scan.type || '').toUpperCase() === 'FITTED'
      && !['BILLED', 'RETURNED_TO_BIN', 'CANCELLED'].includes(String(scan.fittedStatus || scan.status || '').toUpperCase().replace(/[\s-]+/g, '_'));
    const fittedOptions = isAdminUser() && fittedPending
      ? '<option value="fitted-billed">Mark Fitted as Billed</option><option value="fitted-return">Return Fitted Part to Bin</option>'
      : '';
    const deleteOption = canEditDetails ? '<option value="delete">Delete Row</option>' : '';
    const actionDropdown = editOption || fittedOptions || deleteOption
      ? `<select class="app-action-dropdown scan-row-action" data-id="${escapeHtml(id)}" data-details-edit="${canEditDetails ? 'true' : 'false'}" data-return-bin="${escapeHtml(scan.stockDeductedFromBin || scan.binLocation || scan.bin || '')}" aria-label="Scan row action"><option value="">Edit / Delete</option>${editOption}${fittedOptions}${deleteOption}</select>`
      : '<span class="muted">No action</span>';
    if (isBarcodeWorkspaceActive()) {
      return `<tr>
        <td><input class="scan-history-checkbox" type="checkbox" value="${escapeHtml(id)}" aria-label="Select ${escapeHtml(partNumber)}"></td>
        <td>${((state.scanHistoryPage || 1) - 1) * 10 + index + 1}</td>
        <td>${escapeHtml(dateTime(scan.timestamp))}</td>
        <td><span class="scan-type-badge ${escapeHtml(scanType.toLowerCase())}">${escapeHtml(scanType)}</span></td>
        <td>${partLink(partNumber, 'table-link', { scanId: id, dealerCode: scan.dealerCode || '', auditId: scan.auditId || '', copyLabel: 'Part number' })}</td>
        <td title="${escapeHtml(partDescription)}">${escapeHtml(partDescription)}</td>
        <td>${escapeHtml(scan.binLocation || scan.bin || '')}</td><td>${escapeHtml(displayQty)}</td>
        <td>${escapeHtml(money(rowMrp))}</td><td>${escapeHtml(money(rowDlc))}</td>
        <td>${escapeHtml(scan.regdNo || '-')}</td><td>${escapeHtml(scan.jobCardNo || '-')}</td>
        <td title="${escapeHtml(scan.deviceId || '')}">${escapeHtml(String(scan.deviceId || '').startsWith('WEB-') ? 'WEB' : scan.deviceName || scan.deviceId || '-')}</td>
        <td>${actionDropdown}</td></tr>`;
    }
    return `
      <tr>
        <td class="select-cell"><input class="scan-history-checkbox" type="checkbox" value="${escapeHtml(id)}"></td>
        <td>${escapeHtml(dateTime(scan.timestamp))}</td>
        <td>${partLink(partNumber || scan.rawScanString || scan.rawScan || '', 'table-link', {
          removeMode: isAdminUser() ? 'scan' : '',
          scanId: id,
          dealerCode: scan.dealerCode || '',
          auditId: scan.auditId || '',
          copyLabel: 'Part number'
        })}</td>
        <td>${escapeHtml(partDescription)}</td>
        <td>${escapeHtml(scan.productCategory || scan.category || 'Uncategorized')}</td>
        <td>${escapeHtml(money(rowMrp))}</td>
        <td>${escapeHtml(money(rowDlc))}</td>
        <td>${escapeHtml(scan.productGroup || '')}</td>
        <td>${escapeHtml(scan.model || '')}</td>
        <td>${escapeHtml(scan.manufacturingYear || scan.year || '')}</td>
        <td>${escapeHtml(displayQty)}</td>
        <td>${escapeHtml(totalQty)}</td>
        <td>${escapeHtml(scan.type)}</td>
        <td>${escapeHtml(scan.binLocation || scan.bin || '')}</td>
        <td>${escapeHtml(scan.dealerName || scan.dealerCode)}</td>
        <td>${deviceLink(scan.deviceId)}</td>
        <td>${statusCell(scan)}</td>
        <td>${actionDropdown}</td>
      </tr>
    `;
  }

  function bindScanHistoryActions() {
    $$('.scan-row-action').forEach((select) => {
      if (select.dataset.bound === 'true') return;
      select.dataset.bound = 'true';
      select.addEventListener('change', () => {
        const action = select.value;
        select.value = '';
        if (action === 'edit') {
          try {
            openScanEditModal(select.dataset.id);
          } catch (error) {
            toast(error.message, 'error');
          }
        }
        if (action === 'edit-qty') {
          try {
            openScanEditModal(select.dataset.id, 'quantity');
          } catch (error) {
            toast(error.message, 'error');
          }
        }
        if (action === 'edit-bin') {
          try {
            openScanEditModal(select.dataset.id, 'binLocation');
          } catch (error) {
            toast(error.message, 'error');
          }
        }
        if (action === 'mark-outward') {
          markScanOutward(select.dataset.id).catch((error) => toast(error.message, 'error'));
        }
        if (action === 'delete') {
          deleteSingleScan(select.dataset.id).catch((error) => toast(error.message, 'error'));
        }
        if (action === 'fitted-billed') {
          updateFittedStatus(select.dataset.id, 'BILLED').catch((error) => toast(error.message, 'error'));
        }
        if (action === 'fitted-return') {
          const bin = window.prompt('Return to which bin?', select.dataset.returnBin || '');
          if (bin === null) return;
          updateFittedStatus(select.dataset.id, 'RETURNED_TO_BIN', bin).catch((error) => toast(error.message, 'error'));
        }
      });
    });
  }

  async function markScanOutward(scanId) {
    const scan = scanHistoryRecord(scanId);
    if (!scan) throw new Error('Scan record not found');
    const partNumber = normalizePartText(scan.partNumber || scan.part || scan.normalizedPartNumber || '');
    const binLocation = cleanDealerCode(scan.binLocation || scan.bin || '');
    const defaultQty = scanHistoryDisplayQuantity(scan);
    const answer = window.prompt(
      `Enter the quantity sold for ${partNumber} from bin ${binLocation}. The remaining stock will be updated.`,
      String(defaultQty)
    );
    if (answer === null) return;
    const quantity = Number(answer);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new Error('Outward quantity must be greater than zero.');
    }
    if (!window.confirm(`Mark ${quantity} unit(s) of ${partNumber} in bin ${binLocation} as outward?`)) return;

    const result = await api(`/api/scans/${encodeURIComponent(scanId)}/mark-outward`, {
      method: 'POST',
      body: { quantity }
    });
    toast(`${result.message || 'Stock marked outward'} Remaining in ${binLocation}: ${result.remainingQty}.`, 'success');
    markReportsStale('scan marked outward', { autoRefresh: false });
    queueDashboardRefresh(250);
    await loadScanHistory();
  }

  async function updateFittedStatus(scanId, status, returnedToBin = '') {
    const reason = window.prompt('Enter the billing/return reference or reason:', '');
    if (reason === null) return;
    const result = await api(`/api/scans/${encodeURIComponent(scanId)}/fitted-status`, {
      method: 'POST',
      body: JSON.stringify({ status, returnedToBin, reason })
    });
    toast(result.message || 'Fitted status updated', 'success');
    await loadScanHistory();
  }

  function prependScanHistory(scan = {}) {
    const body = $('#scanHistoryRows');
    if (!body || !activeAuditMatchesScan(scan)) return;
    // A server-paginated search is a snapshot. Keep it stable until the user
    // changes the query; locally inserting a scan would corrupt its totals.
    if (scanHistoryPageIsSearch()) return;
    if (!scanMatchesScanHistoryFilters(scan)) return;
    if (body.querySelector('.muted')) body.innerHTML = '';
    const recordKey = scanHistoryRecordKey(scan);
    const alreadyVisible = recordKey && (state.scanHistoryRecords || []).some((item) => scanHistoryRecordKey(item) === recordKey);
    const nextRecords = alreadyVisible
      ? (state.scanHistoryRecords || []).map((item) => scanHistoryRecordKey(item) === recordKey ? scan : item)
      : [scan].concat(state.scanHistoryRecords || []);
    state.scanHistoryRecords = sortScanHistoryRecords(mergeScanHistoryRecords(nextRecords)).slice(0, 20);
    const summary = { ...state.scanHistorySummary, visibleRows: state.scanHistoryRecords.length };
    state.scanHistorySummary = summary;
    renderScanHistoryRecords(state.scanHistoryRecords, state.scanHistorySummary);
    enhanceCoreTables();
  }

  function scanHistoryPageIsSearch() {
    const params = scanHistoryQueryParams();
    return !params.has('recent');
  }

  async function repairSyncStatus() {
    if (!window.confirm('Repair WEB/server-saved pending scan records to synced?')) return;
    const data = await api('/api/scans/repair-sync-status', { method: 'POST', body: {} });
    toast(data.message || 'Sync status repaired');
    queueDashboardRefresh(250);
    await Promise.all([
      loadScanHistory(),
      loadSyncStatus()
    ]);
  }

  function fillPart(form, part) {
    const partInput = $('.partSuggestInput', form);
    if (partInput) partInput.value = part.partNumber || part.partNo || '';
    ['partName', 'bin', 'mrp', 'dlc', 'moq', 'category'].forEach((key) => {
      if (key === 'bin') return; // A master suggestion never selects an inventory source bin.
      const node = `[data-fill="${key}"]`;
      const input = $(node, form) || $(`[name="${key}"]`, form);
      if (input) {
        const value = key === 'bin' ? part.binLocation || part.bin || '' : part[key];
        input.value = ['mrp', 'dlc'].includes(key) && !(Number(value || 0) > 0)
          ? ''
          : value === undefined || value === null ? '' : value;
      }
    });
  }

  function manualMoqValue(value) {
    const number = Number(String(value ?? '').replace(/,/g, '').trim());
    return Number.isInteger(number) && number > 0 ? number : 1;
  }

  function updateBarcodeManualPartWidth(form = $('#barcodeScanForm')) {
    const row = form?.closest('.barcode-manual-panel')?.querySelector('.barcode-manual-fields');
    if (!row) return;
    const partNumber = normalizePartText(form.elements.part?.value || '');
    row.classList.toggle('has-long-part-number', partNumber.length > 12);
  }

  function clearBarcodeManualPartMaster(form) {
    ['partName', 'category', 'mrp', 'dlc', 'moq'].forEach((name) => {
      if (form?.elements[name]) form.elements[name].value = '';
    });
    if (form) form.dataset.moqPart = '';
  }

  function applyBarcodeManualPartMaster(form, master, partNumber, requestId) {
    if (!form || requestId !== state.barcodeManualMoqLookupRequestId
      || normalizePartText(form.elements.part?.value || '') !== partNumber) return false;
    if (!master) {
      clearBarcodeManualPartMaster(form);
      return false;
    }
    fillPart(form, { ...master, partNumber, partNo: partNumber, partName: master.partDescription || master.partName || '' });
    const moq = manualMoqValue(master.moq);
    form.elements.moq.value = String(moq);
    if (form.dataset.manualQuantityPart !== partNumber) form.elements.qty.value = String(moq);
    form.dataset.moqPart = partNumber;
    return true;
  }

  function scheduleBarcodeManualMoqLookup() {
    const form = $('#barcodeScanForm');
    if (!form) return;
    const partNumber = normalizePartText(form.elements.part?.value || '');
    const requestId = ++state.barcodeManualMoqLookupRequestId;
    clearTimeout(state.barcodeManualMoqLookupTimer);
    if (!validPartText(partNumber)) return;
    state.barcodeManualMoqLookupTimer = setTimeout(async () => {
      try {
        const master = await validatePartAgainstMaster(partNumber, cleanDealerCode(form.elements.dealerCode?.value || currentDealerCode()));
        applyBarcodeManualPartMaster(form, master, partNumber, requestId);
      } catch (_) {
        // A failed lookup must not display a stale MOQ from a previous part.
        if (requestId === state.barcodeManualMoqLookupRequestId
          && normalizePartText(form.elements.part?.value || '') === partNumber) clearBarcodeManualPartMaster(form);
      }
    }, 180);
  }

  function bindSuggestions() {
    const bindFields = () => {
      $$('input[name="part"], input[name="partNumber"], #binTransferPartSearch, #binLabelPartSearch, #excelEditPart').forEach((input) => {
        if (input.closest('#localPartForm, #localPartHistoryFilters')) return;
        const form = input.form || input.closest('form');
        const dealer = () => cleanDealerCode(input.id === 'excelEditPart' ? input.closest('dialog')?.dataset.dealerCode : form?.elements.dealerCode?.value || currentDealerCode() || activeDealerId());
        const scanEntrySearch = Boolean(input.id === 'excelEditPart' || input.classList.contains('partSuggestInput') || input.closest('#scanHistoryFilters'));
        const suggestionEndpoint = input.closest('#partSearchForm, #partEntryForm') ? '/api/master/suggestions' : '/api/parts/suggestions';
        window.SmartPartSearch.bind(input, {
          getScope: () => `${state.token || ''}|${dealer()}|${input.id === 'excelEditPart' ? input.closest('dialog')?.dataset.batchId || '' : ''}`,
          isEnabled: () => Boolean(state.token),
          fetchSuggestions: (q, options) => api(`${suggestionEndpoint}?${new URLSearchParams({ q, dealerCode: dealer(), limit: scanEntrySearch ? '5' : '10' })}`, { ...options, timeoutMs: 5000 }),
          ...(scanEntrySearch ? {
            maxResults: 5,
            displayPrice: false,
            widthMode: input.id === 'barcodePartNumber' ? 'wide' : 'input',
            maxWidth: input.id === 'barcodePartNumber' ? 344 : 560,
            debounceMs: 180,
            noResultsMessage: 'No matching part found.',
            ...(input.id === 'barcodePartNumber' ? { avoidSelector: '#saveBarcodeManualScan' } : {})
          } : {}),
          onSelect: (part) => {
            if (input.classList.contains('partSuggestInput')) {
              fillPart(form, { ...part, partName: part.partDescription, partNo: part.partNumber });
              if (input.id === 'barcodePartNumber') scheduleBarcodeManualMoqLookup();
            }
            if (input.closest('#scanHistoryFilters')) {
              state.scanHistoryPage = 1;
              loadScanHistory().catch(error => toast(error.message, 'error'));
            }
            if (input.id === 'binTransferPartSearch') filterRenderedBinTransferParts();
            if (input.id === 'binLabelPartSearch') renderBinLabelParts(state.binLabelParts || []);
            if (input.id === 'partMasterSearchInput') loadParts().catch(error => toast(error.message, 'error'));
          },
          onResults: (parts, q) => {
            if (input.id !== 'barcodePartNumber') return;
            const exact = parts.find(part => part.partNumber.toUpperCase() === q);
            if (exact) fillPart(form, { ...exact, partName: exact.partDescription });
          }
        });
      });
    };
    bindFields();
    new MutationObserver(bindFields).observe(document.body, { childList: true, subtree: true });
  }

  function bindUppercaseInputs() {
    document.addEventListener('input', (event) => {
      const field = event.target;
      if (!field || !['INPUT', 'TEXTAREA'].includes(field.tagName)) return;
      const type = String(field.type || '').toLowerCase();
      if (['password', 'email', 'file', 'number', 'date', 'time', 'datetime-local', 'checkbox', 'radio'].includes(type)) return;
      const start = field.selectionStart;
      const end = field.selectionEnd;
      const upper = field.value.toUpperCase();
      if (field.value !== upper) {
        field.value = upper;
        if (typeof start === 'number' && typeof end === 'number') field.setSelectionRange(start, end);
      }
    });
  }

  function bindMasterSearchSuggestions() { /* Bound by the shared component. */ }

  async function refreshScanViews() {
    if (state.scanRefreshInFlight) {
      state.scanRefreshQueued = true;
      return null;
    }
    state.scanRefreshInFlight = true;
    state.scanRefreshQueued = false;
    try {
      const jobs = [];
      queueDashboardRefresh(250);
      if ($('#scan')?.classList.contains('active')) jobs.push(loadScanHistory());
      if ($('#syncCenter')?.classList.contains('active')) jobs.push(loadSyncStatus());
      return await Promise.all(jobs)
        .catch((error) => console.warn('[SCAN] refresh failed', error));
    } finally {
      state.scanRefreshInFlight = false;
      if (state.scanRefreshQueued) queueScanRefresh(700);
    }
  }

  function queueScanRefresh(delay = 900) {
    clearTimeout(state.scanRefreshTimer);
    state.scanRefreshTimer = setTimeout(() => {
      refreshScanViews().catch((error) => console.warn('[SCAN] queued refresh failed', error));
    }, delay);
  }

  function queueDeviceRefresh(delay = 2500) {
    if (!isAdmin()) return;
    clearTimeout(state.deviceRefreshTimer);
    state.deviceRefreshTimer = setTimeout(() => {
      if (!isAdmin() || document.hidden) return;
      loadDevices().catch((error) => console.warn('[DEVICES] queued refresh failed', error));
    }, delay);
  }

  function refreshScanViewsSoon(delay = 900) {
    queueScanRefresh(delay);
    return Promise.resolve(null);
  }

  function refreshScanViewsNow() {
    clearTimeout(state.scanRefreshTimer);
    return refreshScanViews()
      .catch((error) => console.warn('[SCAN] refresh failed', error));
  }

  function manualBinStorageKey(form) {
    const dealerCode = cleanDealerCode($('[name="dealerCode"]', form)?.value || activeDealerId() || '');
    const dealer = (state.dealers || []).find((item) => cleanDealerCode(item.dealerCode) === dealerCode);
    const auditId = cleanDealerCode(state.activeAudit?.dealerCode) === dealerCode
      ? state.activeAudit?.auditId : dealer?.currentAuditId;
    return `dakshManualLastBin:${state.user?.id || state.user?.username || ''}:${dealerCode}:${auditId || 'active'}`;
  }

  function restoreManualScanBin(form = $('#manualScanForm')) {
    if (!form) return;
    const key = manualBinStorageKey(form);
    if (form.dataset.binScope === key) return;
    form.dataset.binScope = key;
    const binInput = $('[name="bin"]', form);
    if (binInput) binInput.value = storageGet(key) || '';
    updateScanTypeFields(form);
  }

  function resetManualScanFields(form, options = {}) {
    if (!form) return;
    const dealerCode = $('[name="dealerCode"]', form)?.value || selectedScanDealerCode() || '';
    const staffName = $('[name="staffName"]', form)?.value || (state.user ? state.user.name || state.user.username || '' : '');
    const scanType = $('[name="type"]', form)?.value || 'INWARD';
    const bin = options.keepBin === false ? '' : $('[name="bin"]', form)?.value || '';
    form.reset();
    if (dealerCode) setDealerSelectValue($('[name="dealerCode"]', form), dealerCode);
    const typeInput = $('[name="type"]', form);
    if (typeInput) typeInput.value = scanType;
    const staffInput = $('[name="staffName"]', form);
    if (staffInput) staffInput.value = staffName;
    const qtyInput = $('[name="qty"]', form);
    if (qtyInput) qtyInput.value = 1;
    ['part', 'partName', 'bin', 'mrp', 'dlc', 'category', 'rawScan'].forEach((name) => {
      const input = $(`[name="${name}"]`, form);
      if (input) input.value = '';
    });
    const binInput = $('[name="bin"]', form);
    if (binInput) binInput.value = bin;
    $$('.suggest-menu', form).forEach((menu) => {
      menu.innerHTML = '';
      menu.style.display = 'none';
    });
    updateScanTypeFields(form);
    if (form.elements.type.value === 'INWARD' && bin) validateManualSourceBin(form).catch(console.warn);
    (bin ? $('[name="part"]', form) : binInput)?.focus();
  }

  function updateScanTypeFields(form) {
    if (!form) return;
    if (form.id === 'barcodeScanForm') {
      updateBarcodeWorkspace(form);
      return;
    }
    const scanType = String($('[name="type"]', form)?.value || 'INWARD').trim().toUpperCase();
    const isFitted = scanType === 'FITTED';
    $$('.fitted-only', form).forEach((label) => {
      label.classList.toggle('hidden', !isFitted);
      $$('input, select, textarea', label).forEach((field) => {
        field.required = isFitted;
        field.disabled = !isFitted;
        if (!isFitted) field.value = '';
      });
    });
    const binInput = $('[name="bin"], [name="binLocation"]', form);
    const binLabel = binInput?.closest('label');
    const deductionScan = ['OUTWARD', 'FITTED', 'DAMAGE'].includes(scanType);
    const needsSourceBinFirst = deductionScan;
    const upiFirstBarcode = form.id === 'barcodeScanForm' && ['OUTWARD', 'FITTED'].includes(scanType);
    // INWARD needs a destination before a part is entered. A deduction needs
    // the part first so we can offer only bins that actually hold that part.
    const manualBinFirst = form.id === 'manualScanForm' && scanType === 'INWARD';
    const manualBinValue = String(binInput?.value || '').trim();
    const manualBinMissing = manualBinFirst && (!manualBinValue || (scanType === 'INWARD' && state.validatedManualBin !== binValidationKey(form.elements.dealerCode.value, manualBinValue, 'manual')));
    const showPartLookupBin = !upiFirstBarcode;
    if (binInput) {
      binInput.required = (form.id === 'manualScanForm' && scanType !== 'VERIFICATION') || (!upiFirstBarcode && needsSourceBinFirst) || (form.id === 'barcodeScanForm' && ['INWARD', 'DAMAGE'].includes(scanType));
      binInput.disabled = form.id === 'barcodeScanForm' && scanType === 'VERIFICATION';
    }
    if (binLabel && form.id === 'barcodeScanForm') {
      const showBin = !['VERIFICATION'].includes(scanType)
        && showPartLookupBin;
      binLabel.classList.toggle('hidden', !showBin);
    }
    if (binLabel) {
      binLabel.classList.toggle('source-bin-required', needsSourceBinFirst);
      binLabel.classList.toggle('source-bin-missing', needsSourceBinFirst && !String(binInput?.value || '').trim());
    }
    if (form.id === 'manualScanForm') {
      const label = $('#manualBinLabel');
      const hint = $('#manualBinHint');
      if (label) label.firstChild.textContent = deductionScan ? 'Source Bin Location *' : 'Bin Location *';
      if (hint) hint.textContent = deductionScan
        ? 'Enter the part number first. Choose the physical source bin shown with its available quantity.'
        : 'Bin stays selected after saving. Change it when moving to another location.';
    }
    const partInput = $('[name="part"]', form);
    const rawInput = $('[name="rawScan"]', form);
    if (partInput) {
      partInput.disabled = manualBinMissing;
      if (form.id === 'manualScanForm') partInput.placeholder = manualBinMissing ? 'Enter bin first' : 'Enter part number';
      partInput.required = !upiFirstBarcode;
      partInput.readOnly = upiFirstBarcode;
      partInput.closest('label')?.classList.toggle('hidden', upiFirstBarcode);
    }
    if (rawInput) rawInput.disabled = manualBinMissing;
    if (form.id === 'manualScanForm') $$('button[type="submit"]', form).forEach(button => { button.disabled = manualBinMissing; });
    if (form.id === 'barcodeScanForm') {
      const ready = upiFirstBarcode || !needsSourceBinFirst || Boolean(String(binInput?.value || '').trim());
      setLivePill('barcodeReadyStatus', ready ? (upiFirstBarcode ? 'Ready for UPI / QR Scan' : 'Ready for Scan') : 'Enter Bin Location', ready);
    }
  }

  async function confirmManualDuplicateAndAddQuantity(form, normalized, error) {
    const duplicate = error?.data || {};
    const partNumber = duplicate.partNumber || normalized.partNumber;
    const binLocation = duplicate.binLocation || normalized.binLocation || '-';
    const existingQty = Number(duplicate.existingQty ?? duplicate.scan?.qty ?? duplicate.scan?.quantity ?? 0);
    const addQty = Number(duplicate.requestedQty ?? normalized.qty ?? normalized.quantity ?? 0);
    const message = `Part ${partNumber} is already available in bin ${binLocation}.\nCurrent quantity: ${existingQty}.\nDo you want to add ${addQty} more?`;
    if (!window.confirm(message)) return;

    normalized.reason = 'Manual quantity addition';
    normalized.remarks = '';
    normalized.addManualQuantity = true;
    normalized.confirmAddQuantity = true;
    normalized.manualAddRequestId = `MANUAL-ADD-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
    try {
      const updateData = await api('/api/scans/process', { method: 'POST', body: normalized, timeoutMs: 20000 });
      playScanTone('success');
      toast(updateData.message || 'Manual quantity updated');
      resetManualScanFields(form);
      if (updateData.scan) {
        prependScanHistory(updateData.scan);
        handleNewScan(updateData.scan, { showSuccess: true }).catch(() => undefined);
      }
      loadScanHistory().catch(() => undefined);
      queueReconciliationRefresh('manual quantity update');
      markReportsStale('manual quantity update', { autoRefresh: false });
    } catch (updateError) {
      playScanTone('error');
      toast(updateError.message || 'Manual quantity update failed', 'error');
    }
  }

  function showFirstReceipt(firstReceipt) {
    const notice = $('#firstReceiptNotice');
    if (!notice) return;
    notice.hidden = !firstReceipt?.firstRecorded;
    if (!firstReceipt?.firstRecorded) return;
    setText('firstReceiptDetail', `${firstReceipt.partNumber} has no earlier recorded inward transaction for this dealer.`);
    setText('firstReceiptReconciliation', firstReceipt.reconciliationStatus === 'Not Found'
      ? 'Not Found in Reconciliation. This may be an old part missing from the uploaded file; verify before confirming.'
      : firstReceipt.reconciliationStatus === 'Found'
        ? 'Found in Reconciliation.'
        : 'Reconciliation has not been uploaded for this audit. Identification is not yet checked.');
  }

  async function submitScan(form, options = {}) {
    const frontendSaveStartedAt = performance.now();
    const payload = options.payload || formObject(form);
    const isBarcodeForm = form.id === 'barcodeScanForm';
    payload.deviceId = payload.deviceId || ensureDeviceId();
    if (!payload.staffName && state.user) payload.staffName = state.user.name || state.user.username;
    if (isBarcodeForm && !payload.rawScan) payload.rawScan = payload.part || '';
    const normalized = normalizeScanPayload(payload);
    normalized.scanRequestId = normalized.scanRequestId || (window.crypto?.randomUUID ? window.crypto.randomUUID() : `scan-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    normalized.scanType = String(normalized.scanType || normalized.type || 'INWARD').trim().toUpperCase();
    normalized.type = normalized.scanType;
    if (isBarcodeForm && (normalized.upiId || normalized.upiNo || extractUpiIdFromText(normalized))) {
      const decoded = window.DakshScanParser.parseScannedCode(payload.rawScan);
      if (!decoded.success) throw new Error(decoded.reason || 'Invalid barcode');
      normalized.qty = decoded.quantity;
      normalized.quantity = decoded.quantity;
    }
    normalized.binLocation = normalizePartText(normalized.binLocation);
    normalized.bin = normalized.binLocation;
    normalized.source = isBarcodeForm ? 'barcode' : (normalized.source || 'manual');
    normalized.scanMode = isBarcodeForm ? 'Barcode/Web Scan' : (normalized.scanMode || 'Manual');
    if (isBarcodeForm) {
      const rawValue = normalized.rawScan || normalized.rawScanString || normalized.rawBarcode || '';
      let validation = window.DakshScanParser?.validateScannerSequence(
        rawValue,
        normalized.barcodeFormat || payload.source?.barcodeFormat
      );
      if (validation?.requiresIdentityLookup) {
        try {
          const resolved = await api(`/api/scans/resolve-code?${new URLSearchParams({
            dealerCode: normalized.dealerCode, rawValue, barcodeFormat: 'UNKNOWN' })}`);
          validation = { valid: resolved.success === true };
        } catch (_) { validation = { valid: false }; }
      }
      if (!validation?.valid) {
        const parser = window.DakshScanParser;
        const title = parser?.invalidScannerSequenceTitle || 'Invalid Barcode / QR Sequence';
        const message = parser?.invalidScannerSequenceMessage || 'Only valid 1D barcode or 2D QR sequences are allowed here. To enter a part number, use Manual Entry, Local Part, or Excel Stock Upload.';
        playScanTone('error');
        toast(`${title}: ${message}`, 'error');
        setLivePill('barcodeReadyStatus', 'Rejected - Ready', false);
        resetBarcodeScanFields(form, normalized, options.expectedRaw);
        setTimeout(focusNextBarcodeField, 700);
        return;
      }
    }
    if (isBarcodeForm && !['OUTWARD', 'FITTED', 'VERIFICATION'].includes(normalized.scanType) && !String(normalized.binLocation || '').trim()) {
      toast('Please select or scan Source Bin Location first.', 'error');
      $('#barcodeBinLocation')?.focus();
      return;
    }
    if (!isBarcodeForm && normalized.scanType !== 'VERIFICATION' && !String(normalized.binLocation || '').trim()) {
      toast('Enter Source Bin Location first.', 'error');
      $('[name="bin"]', form)?.focus();
      return;
    }
    if (normalized.scanType === 'VERIFICATION') {
      if (!validPartText(normalized.partNumber || normalized.part)) {
        playScanTone('error');
        toast('Invalid part number format', 'error');
        return;
      }
      try {
        const data = await api('/api/scans/verify', { method: 'POST', body: normalized });
        playScanTone(data.found ? 'success' : 'error');
        toast(data.message || (data.found ? 'Part Found' : 'Part Not Found'), data.found ? 'success' : 'error');
        if (isBarcodeForm) {
          resetBarcodeScanFields(form, normalized, options.expectedRaw);
          setStatusPill('barcodeReadyStatus', data.message || (data.found ? 'Part Found' : 'Part Not Found'), data.found ? 'yellow' : 'red');
          setTimeout(() => {
            focusNextBarcodeField();
          }, 1200);
        } else {
          resetManualScanFields(form);
        }
      } catch (error) {
        playScanTone('error');
        toast(error.message, 'error');
        if (isBarcodeForm) {
          setLivePill('barcodeReadyStatus', 'Verification failed', false);
          resetBarcodeScanFields(form, normalized, options.expectedRaw);
          setTimeout(focusNextBarcodeField, 900);
        }
      }
      return;
    }
    const scanPartNumber = normalizePartText(normalized.partNumber || normalized.part || '');
    const upiFirstBarcode = isBarcodeForm && ['OUTWARD', 'FITTED'].includes(normalized.scanType);
    const hasUpiIdentity = Boolean(normalized.upiId || normalized.upiNo || extractUpiIdFromText(normalized));
    if (!validPartText(scanPartNumber) && !(upiFirstBarcode && hasUpiIdentity)) {
      playScanTone('error');
      toast('Invalid part number format', 'error');
      if (isBarcodeForm) {
        setLivePill('barcodeReadyStatus', 'Rejected - Ready', false);
        resetBarcodeScanFields(form, normalized, options.expectedRaw);
        setTimeout(focusNextBarcodeField, 900);
      }
      return;
    }
    // Keep manual saves to one request. The save endpoint validates the part
    // against master data and enriches the saved inventory record itself.
    if (!isBarcodeForm && !payload.rawScan && !payload.rawScanString && !payload.rawBarcode && !payload.rawScanValue && !payload.barcode && !payload.barcodeValue && !payload.scanValue && !payload.scanText) {
      normalized.rawScan = '';
      normalized.rawScanString = '';
      normalized.rawBarcode = '';
      normalized.rawScanValue = '';
    }
    normalized.synced = true;
    normalized.isSynced = true;
    normalized.syncStatus = 'synced';
    const needsManualBin = ['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE'].includes(normalized.scanType) && !upiFirstBarcode;
    if (needsManualBin && !normalized.binLocation) {
      playScanTone('error');
      const prompt = 'Please enter/select bin location before scanning.';
      toast(prompt, 'error');
      if (isBarcodeForm) {
        setLivePill('barcodeReadyStatus', 'Enter Bin Location', false);
        $('#barcodeBinLocation')?.focus();
      } else if (!isBarcodeForm) {
        form.elements.bin?.focus();
      }
      return;
    }
    if (normalized.scanType === 'FITTED' && (!String(normalized.regdNo || '').trim() || !String(normalized.jobCardNo || '').trim())) {
      playScanTone('error');
      toast('Regd No and Job Card No are required for fitted parts.', 'error');
      return;
    }
    const rawBarcodeText = normalizePartText(normalized.rawScan || normalized.rawScanString || normalized.rawBarcode || normalized.rawScanValue || normalized.barcode || normalized.barcodeValue || normalized.scanValue || normalized.scanText || '');
    if ((!isBarcodeForm || !rawBarcodeText) && !validPartText(normalized.partNumber)) {
      playScanTone('error');
      toast('Invalid part number format', 'error');
      return;
    }
    if (isBarcodeForm && isBarcodeScanRecentlyLocked(normalized, 3000)) {
      playScanTone('error');
      toast('This UPI / QR was just scanned. Check the previous scan result.', 'error');
      setLivePill('barcodeReadyStatus', 'Duplicate blocked', false);
      resetBarcodeScanFields(form, normalized, options.expectedRaw);
      setTimeout(focusNextBarcodeField, 700);
      return;
    }

    // The save endpoint validates duplicates and smart-bin conflicts together.
    // Do not make a separate preflight request for manual saves.

    if (!isBarcodeForm && options.confirmBeforeSave !== false) {
      const confirmMessage = [
        'Do you want to save this manual scan?',
        `Part: ${normalized.partNumber}`,
        `Quantity: ${normalized.qty}`,
        `Bin: ${normalized.binLocation || '-'}`
      ].join('\n');
      if (!window.confirm(confirmMessage)) return;
    }
    if (!isBarcodeForm) {
      const requestId = normalized.manualAddRequestId || normalized.uniqueScanId || `WEB-MANUAL-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      normalized.manualAddRequestId = requestId;
      normalized.uniqueScanId = normalized.uniqueScanId || requestId;
      normalized.scanId = normalized.scanId || requestId;
    }
    // Persist a physical scanner capture before starting its online request.
    // The same scan ID is used for retries, so a page close or lost response
    // cannot turn the retry into a second inventory row.
    if (isBarcodeForm) {
      try {
        enqueueScan(normalized, 'Awaiting server confirmation');
      } catch (queueError) {
        console.warn('[SCAN] local barcode queue write failed', queueError.message);
      }
    }

    try {
      const requestStartedAt = performance.now();
      let data;
      try { data = await api('/api/scans/process', { method: 'POST', body: normalized, timeoutMs: 20000 }); }
      catch (error) {
        if (!error.data?.requiresBinSelection) throw error;
        const bin = await window.DakshSkuBinPicker.choose(error.data.binOptions, normalized.partNumber);
        if (!bin) throw error;
        normalized.binLocation = normalized.bin = bin;
        data = await api('/api/scans/process', { method: 'POST', body: normalized, timeoutMs: 20000 });
      }
      if (window.SCAN_PERF_LOGS === true) {
        console.info('[SCAN_PERF_BROWSER]', JSON.stringify({
          scanId: clean(normalized.scanId || normalized.uniqueScanId || ''),
          scanType: normalized.scanType,
          requestMs: Math.round(performance.now() - requestStartedAt),
          status: clean(data.status || (data.duplicate ? 'duplicate' : 'synced')),
          apiCalls: 1
        }));
      }
      if (data.partSummary && cleanDealerCode(data.scan?.dealerCode || '') === scanStockDealerCode()) renderPartStockSummary(data.partSummary);
      showFirstReceipt(data.firstReceipt);
      if (data && data.scan) {
        // Handle successful save
        const savedScan = data.scan || {};
        addSyncLog({
          partNumber: savedScan.partNumber || savedScan.part || normalized.partNumber,
          upiId: savedScan.upiId || savedScan.upiNo || normalized.upiId,
          dealer: savedScan.dealerCode || normalized.dealerCode,
          status: data.duplicate ? 'duplicate' : 'synced',
          errorMessage: data.duplicate ? 'Duplicate scan skipped' : ''
        });
        rememberLastSyncTime(data.completedAt || data.lastSyncTime || data.lastSync || new Date().toISOString());
        handleNewScan(data.scan, { showSuccess: !data.duplicate }).catch((error) => console.warn('[SCAN] latest row update failed', error));
      }
      if (isBarcodeForm) removeQueuedBarcodeScan(normalized);
      console.info('[SCAN_SAVE_BROWSER_TIMING]', JSON.stringify({ scanRequestId: normalized.scanRequestId, durationMs: Math.round(performance.now() - frontendSaveStartedAt), outcome: data.duplicate ? 'DUPLICATE' : 'SUCCESS' }));
      playScanTone(data.duplicate ? 'duplicate' : 'success');
      if (isBarcodeForm) {
        if (data.scan && !String($('#barcodeRaw')?.value || '').trim() && !form.elements.part.value) fillPart(form, {
          ...data.scan,
          partName: data.scan.partDescription || data.scan.partName,
          category: data.scan.category || data.scan.productCategory
        });
        if (normalized.scanType === 'OUTWARD' && data.scan) {
          setText('barcodeCurrentBin', data.scan.binLocation || data.scan.bin || 'Workshop');
          toast(`Picked From: ${data.scan.binLocation || data.scan.bin || 'Workshop'}`);
        } else {
          localStorage.setItem(BARCODE_LAST_BIN_KEY, form.elements.binLocation.value);
        }
        lockBarcodeScan(data.scan || normalized, 1800);
        state.barcodeLastRaw = rawBarcodeText || state.barcodeLastRaw;
        state.barcodeLastAt = Date.now();
        resetBarcodeScanFields(form, normalized, options.expectedRaw);
        setLivePill('barcodeReadyStatus', data.duplicate ? 'Duplicate skipped' : 'Saved', true);
        focusNextBarcodeField();
      } else {
        if (normalized.binLocation) storageSet(manualBinStorageKey(form), normalized.binLocation);
        resetManualScanFields(form);
      }
      markReportsStale(isBarcodeForm ? 'barcode scan' : 'manual scan', { autoRefresh: false });
      return data;
    } catch (error) {
      console.info('[SCAN_SAVE_BROWSER_TIMING]', JSON.stringify({ scanRequestId: normalized.scanRequestId, durationMs: Math.round(performance.now() - frontendSaveStartedAt), outcome: 'FAILED', status: Number(error.status || 0) }));
      if (error.status === 409 && error.data?.smartBinWarning) {
        // Handle the smart bin warning returned from the server
        const smartBinPayload = error.data.smartBinSuggestion || error.data || {};
        const decision = await openSmartBinSuggestionModal({
          ...smartBinPayload,
          partDescription: normalized.partDescription || normalized.partName || error.data.partDescription || '',
          currentBin: smartBinPayload.currentBin || normalized.binLocation || '',
          requireReason: false
        });
        if (!decision) {
          if (isBarcodeForm) removeQueuedBarcodeScan(normalized);
          if (isBarcodeForm) {
            resetBarcodeScanFields(form, normalized, options.expectedRaw);
            setTimeout(focusNextBarcodeField, 700);
          } else {
            resetManualScanFields(form);
          }
          return;
        }
        normalized.smartBinEnabled = true;

        // Apply user's decision from the popup
        normalized.smartBinSuggestedBin = cleanDealerCode(decision.suggestedBin || smartBinPayload.suggestedBin || normalized.binLocation || '');
        normalized.smartBinCurrentBin = cleanDealerCode(decision.currentBin || smartBinPayload.currentBin || normalized.binLocation || '');
        normalized.smartBinSelectedBin = cleanDealerCode(decision.selectedBin || normalized.binLocation || '');
        normalized.smartBinExistingBins = Array.isArray(decision.existingBins) ? decision.existingBins : (Array.isArray(smartBinPayload.existingBins) ? smartBinPayload.existingBins : []);
        normalized.smartBinAllowMultipleLocations = smartBinPayload.allowMultipleLocations === undefined
          ? true
          : Boolean(smartBinPayload.allowMultipleLocations);
        normalized.smartBinMaxAllowedLocationsPerPart = Math.max(1, Number.parseInt(String(smartBinPayload.maxAllowedLocationsPerPart || 3), 10) || 3);
        normalized.smartBinReasonRequired = false;
        normalized.smartBinDecision = String(decision.action || '').trim().toUpperCase();
        normalized.smartBinReason = normalized.smartBinDecision === 'SAVE_NEW_BIN'
          ? 'User confirmed different bin'
          : String(decision.reason || 'User selected existing bin').trim();
        normalized.smartBinCheckedAt = String(decision.checkedAt || new Date().toISOString());
        normalized.smartBinDecisionAt = String(decision.decisionAt || new Date().toISOString());
        normalized.smartBinDecisionBy = String(decision.decisionBy || state.user?.name || state.user?.username || state.user?.email || '').trim();
        normalized.smartBinLocationType = normalized.smartBinDecision === 'SAVE_NEW_BIN' ? 'SECONDARY' : 'PRIMARY';
        normalized.smartBinIsSecondaryLocation = normalized.smartBinDecision === 'SAVE_NEW_BIN';
        normalized.allowCrossBinDuplicate = normalized.smartBinIsSecondaryLocation;
        normalized.smartBinAuditTrail = {
          enabled: true,
          decision: normalized.smartBinDecision,
          reason: normalized.smartBinReason,
          suggestedBin: normalized.smartBinSuggestedBin,
          selectedBin: normalized.smartBinSelectedBin,
          currentBin: normalized.smartBinCurrentBin,
          existingBins: normalized.smartBinExistingBins,
          allowMultipleLocations: normalized.smartBinAllowMultipleLocations,
          maxAllowedLocationsPerPart: normalized.smartBinMaxAllowedLocationsPerPart,
          reasonRequired: normalized.smartBinReasonRequired,
          checkedAt: normalized.smartBinCheckedAt,
          decisionAt: normalized.smartBinDecisionAt,
          decisionBy: normalized.smartBinDecisionBy,
          locationType: normalized.smartBinLocationType,
          isSecondaryLocation: normalized.smartBinIsSecondaryLocation
        };
        if (normalized.smartBinDecision === 'USE_EXISTING_BIN') {
          const selectedBin = cleanDealerCode(normalized.smartBinSelectedBin || smartBinPayload.suggestedBin || normalized.binLocation || '');
          if (selectedBin) {
            normalized.binLocation = selectedBin;
            normalized.bin = selectedBin;
          }
        }
        let retryData;
        try {
          const retryStartedAt = performance.now();
          retryData = await api('/api/scans/process', { method: 'POST', body: normalized, timeoutMs: 20000 });
          if (window.SCAN_PERF_LOGS === true) {
            console.info('[SCAN_PERF_BROWSER]', JSON.stringify({
              scanId: clean(normalized.scanId || normalized.uniqueScanId || ''),
              scanType: normalized.scanType,
              requestMs: Math.round(performance.now() - retryStartedAt),
              status: clean(retryData.status || (retryData.duplicate ? 'duplicate' : 'synced')),
              apiCalls: 1,
              retry: true
            }));
          }
        } catch (retryError) {
          if (!isBarcodeForm && retryError.status === 409 && retryError.data?.manualDuplicate) {
            await confirmManualDuplicateAndAddQuantity(form, normalized, retryError);
            return;
          }
          throw retryError;
        }
        if (retryData.partSummary && cleanDealerCode(retryData.scan?.dealerCode || '') === scanStockDealerCode()) renderPartStockSummary(retryData.partSummary);
        showFirstReceipt(retryData.firstReceipt);
        if (retryData && retryData.scan) {
          const savedScan = retryData.scan || {};
          addSyncLog({
            partNumber: savedScan.partNumber || savedScan.part || normalized.partNumber,
            upiId: savedScan.upiId || savedScan.upiNo || normalized.upiId,
            dealer: savedScan.dealerCode || normalized.dealerCode,
            status: retryData.duplicate ? 'duplicate' : 'synced',
            errorMessage: retryData.duplicate ? 'Duplicate scan skipped' : ''
          });
          rememberLastSyncTime(retryData.completedAt || retryData.lastSyncTime || retryData.lastSync || new Date().toISOString());
          handleNewScan(retryData.scan, { showSuccess: !retryData.duplicate }).catch((error) => console.warn('[SCAN] latest row update failed', error));
        }
        if (isBarcodeForm) removeQueuedBarcodeScan(normalized);
        playScanTone(retryData.duplicate ? 'duplicate' : 'success');
        if (isBarcodeForm) {
          if (normalized.scanType !== 'OUTWARD') localStorage.setItem(BARCODE_LAST_BIN_KEY, form.elements.binLocation.value);
          lockBarcodeScan(retryData.scan || normalized, 1800);
          state.barcodeLastRaw = rawBarcodeText || state.barcodeLastRaw;
          state.barcodeLastAt = Date.now();
          resetBarcodeScanFields(form, normalized, options.expectedRaw);
          setLivePill('barcodeReadyStatus', retryData.duplicate ? 'Duplicate skipped' : 'Saved', true);
          focusNextBarcodeField();
        } else {
          resetManualScanFields(form);
        }
        markReportsStale(isBarcodeForm ? 'barcode scan' : 'manual scan', { autoRefresh: false });
        return retryData;
      }
      if (
        error.status === 409
        && (isBarcodeForm || error.data?.duplicate || error.data?.upiDuplicate)
        && !error.data?.fittedDuplicate
        && !(!isBarcodeForm && error.data?.manualDuplicate)
      ) {
        if (isBarcodeForm) removeQueuedBarcodeScan(normalized);
        playScanTone(error.data?.upiDuplicate ? 'error' : 'duplicate');
        const duplicateScan = error.data?.scan || error.data?.existing || normalized;
        addSyncLog({
          partNumber: duplicateScan.partNumber || duplicateScan.part || normalized.partNumber,
          upiId: duplicateScan.upiId || duplicateScan.upiNo || normalized.upiId,
          dealer: duplicateScan.dealerCode || normalized.dealerCode,
          status: 'duplicate',
          errorMessage: error.message
        });
        toast(error.message, 'error');
        if (isBarcodeForm) {
          setLivePill('barcodeReadyStatus', 'Duplicate - Ready Next', false);
          resetBarcodeScanFields(form, normalized, options.expectedRaw);
          setTimeout(focusNextBarcodeField, 700);
        }
        return;
      }
      if (!isBarcodeForm && error.status === 409 && error.data?.manualDuplicate) {
        playScanTone('duplicate');
        await confirmManualDuplicateAndAddQuantity(form, normalized, error);
        return;
      }
      if (error.status === 409 && error.data?.fittedDuplicate) {
        playScanTone('duplicate');
        if (window.confirm(error.data.message || 'This fitted part already exists for this vehicle/job card. Add quantity?')) {
          normalized.reason = 'Fitted quantity addition';
          normalized.remarks = '';
          normalized.addFittedQuantity = true;
          const updateData = await api('/api/scans/process', { method: 'POST', body: normalized });
          playScanTone('success');
          toast(updateData.message || 'Fitted part quantity updated');
          if (isBarcodeForm) {
            resetBarcodeScanFields(form, normalized, options.expectedRaw);
            setTimeout(focusNextBarcodeField, 700);
          }
          else resetManualScanFields(form);
          if (updateData.scan) handleNewScan(updateData.scan, { showSuccess: true }).catch(() => undefined);
        }
        return;
      }
      if (error.status === 409 && isAdmin()) {
        const warnings = (error.data.warnings || []).join(', ');
        const unknownBlocked = /part does not exist|unknown/i.test(warnings) && localStorage.getItem('dakshAllowUnknown') !== 'true';
        if (unknownBlocked) {
          playScanTone('error');
          toast('Unknown part save is disabled for this account', 'error');
          return;
        }
        if (window.confirm(`Warnings: ${warnings}\nOverride and save?`)) {
          normalized.override = true;
          const overrideData = await api('/api/scans/manual', { method: 'POST', body: normalized });
          playScanTone(overrideData.duplicate ? 'duplicate' : 'success');
          resetManualScanFields(form);
          if (overrideData.scan) handleNewScan(overrideData.scan, { showSuccess: true }).catch(() => undefined);
        }
        return;
      }
      if (isRetryableTransportError(error)) {
        const queued = enqueueScan(normalized, error.message || 'Server unavailable; scan saved locally');
        if (isBarcodeForm) {
          if (normalized.scanType !== 'OUTWARD') localStorage.setItem(BARCODE_LAST_BIN_KEY, form.elements.binLocation.value);
          lockBarcodeScan(queued, 900);
          state.barcodeLastRaw = rawBarcodeText || state.barcodeLastRaw;
          state.barcodeLastAt = Date.now();
          resetBarcodeScanFields(form, normalized, options.expectedRaw);
          setStatusPill('barcodeReadyStatus', 'Pending - saved locally', 'yellow');
          setTimeout(focusNextBarcodeField, 900);
        } else {
          resetManualScanFields(form);
        }
        playScanTone('warning');
        toast('Server unavailable. Scan saved locally and will retry automatically.', 'warning');
        updateSyncBadges();
        schedulePendingSync(350);
        return;
      }
      if (isBarcodeForm) removeQueuedBarcodeScan(normalized);
      playScanTone('error');
      toast(error.message, 'error');
      if (isBarcodeForm) {
        setLivePill('barcodeReadyStatus', /not found|reject/i.test(error.message) ? 'Rejected - Ready' : 'Fix Error', false);
        resetBarcodeScanFields(form, normalized, options.expectedRaw);
        setTimeout(focusNextBarcodeField, 1000);
      }
    }
  }

  function readMobileQueue() {
    const text = $('#mobileSyncQueue').value.trim();
    if (!text) return [];
    if (text.startsWith('[') || text.startsWith('{')) {
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : [parsed];
    }
    return text.split(/\r?\n/).filter(Boolean).map((rawScan) => ({ rawScan }));
  }

  function enqueueMobileTextQueue() {
    let scans = [];
    try {
      scans = readMobileQueue();
    } catch (error) {
      toast('Mobile queue JSON is invalid', 'error');
      return false;
    }
    try {
      scans.forEach((scan) => enqueueScan(scan, 'Imported from mobile sync input'));
    } catch (error) {
      toast(error.message, 'error');
      return false;
    }
    if (scans.length) $('#mobileSyncQueue').value = '';
    return true;
  }

  async function syncPendingQueue(options = {}) {
    if (state.syncInProgress) return { skipped: true };
    try {
      if (options.checkHealth !== false) {
        await loadHealth();
        await loadActiveAudit({ silent: true, allowMissing: true });
        setHeaderSyncStatus('Synced', true);
        setDashboardSyncStatus('Synced', true);
      }
    } catch (error) {
      error.healthFailed = true;
      setHeaderSyncStatus('Failed', false);
      setDashboardSyncStatus('Failed', false);
      updateSyncBadges({ serverStatus: 'offline', databaseStatus: 'offline', db: 'disconnected' });
      if (!options.silent) toast(error.message, 'error');
      if (!options.silent) addSyncLog({ status: 'failed', errorMessage: error.message });
      return { success: false, message: error.message, healthFailed: true };
    }

    const queue = getSyncQueue();
    const records = queue
      .filter((item) => String(item.scanType || item.type || '').toUpperCase() !== 'VERIFICATION')
      .filter((item) => options.includeFailed || item.localStatus !== 'failed');
    if (!records.length) {
      updateSyncBadges();
      setHeaderSyncStatus('Synced', true);
      setDashboardSyncStatus('Synced', true);
      return { success: true, syncedCount: 0, synced: 0 };
    }

    state.syncInProgress = true;
    setHeaderSyncStatus('Syncing', true);
    setDashboardSyncStatus('Syncing', true);
    try {
      const outcomes = new Map();
      const insertedRecords = [];
      const logs = [];
      let syncedCount = 0;
      let duplicateCount = 0;
      let rejectedCount = 0;
      let failedCount = 0;
      let pendingCount = 0;

      for (const record of records) {
        const recordKey = record.syncKey || record.localId || record.uniqueScanId || record.scanId;
        let outbound = normalizeScanPayload(applyActiveAuditToPayload({
          ...record,
          uniqueScanId: record.uniqueScanId || record.localId || record.scanId,
          scanId: record.scanId || record.localId || record.uniqueScanId,
          clientScanId: record.clientScanId || record.localId || record.scanId,
          clientSyncKey: record.clientSyncKey || record.syncKey
        }));
        const smartBinEligibleScan = ['INWARD', 'DAMAGE', 'AUDIT'].includes(outbound.scanType);
        if (state.smartBinSettings?.enabled !== false && smartBinEligibleScan && outbound.dealerCode && outbound.auditId && outbound.partNumber && outbound.binLocation) {
          try {
            let suggestion = localSmartBinSuggestion(outbound);
            if (!suggestion?.shouldPrompt) {
              suggestion = await api('/api/scans/smart-bin-check', {
                method: 'POST',
                body: {
                  dealerCode: outbound.dealerCode,
                  auditId: outbound.auditId,
                  partNumber: outbound.partNumber,
                  partDescription: outbound.partDescription || outbound.partName || '',
                  binLocation: outbound.binLocation,
                  scanType: outbound.scanType,
                  qty: outbound.qty,
                  refresh: true
                },
                timeoutMs: 1800
              });
            }
            if (suggestion && suggestion.shouldPrompt) {
              const decision = await openSmartBinSuggestionModal({
                ...suggestion,
                currentBin: suggestion.currentBin || outbound.binLocation || outbound.bin || '',
                newBin: suggestion.newBin || outbound.binLocation || outbound.bin || '',
                existingBin: suggestion.existingBin || (Array.isArray(suggestion.existingBins) && suggestion.existingBins[0] && suggestion.existingBins[0].binLocation) || '',
                requireReason: Boolean(state.smartBinSettings?.requireReason ?? true)
              });
              if (!decision) {
                outcomes.set(recordKey, { remove: true, status: 'rejected', message: 'Smart bin confirmation cancelled' });
                rejectedCount += 1;
                logs.push({
                  partNumber: record.partNumber || record.part,
                  upiId: record.upiId,
                  dealer: record.dealerCode,
                  status: 'rejected',
                  errorMessage: 'Smart bin confirmation cancelled'
                });
                continue;
              }
              applySmartBinDecisionToScan(outbound, suggestion, decision, {
                reasonRequired: Boolean(state.smartBinSettings?.requireReason ?? true)
              });
            }
          } catch (error) {
            console.warn('[SMART BIN] preflight skipped', error.message);
            addConnectionLog(`Smart bin preflight skipped: ${error.message}`, 'warning');
          }
        }
        // /api/scans/process applies the duplicate policy as part of the save.
        // A separate duplicate request here can hang queue retries and repeats
        // work already done by the authoritative save endpoint.
        try {
          const result = await api('/api/scans/process', { method: 'POST', body: outbound, timeoutMs: 20000 });
          const saved = result.scan || outbound;
          outcomes.set(recordKey, { remove: true });
          syncedCount += 1;
          insertedRecords.push(saved);
          logs.push({
            partNumber: saved.partNumber || saved.part || record.partNumber || record.part,
            upiId: saved.upiId || saved.upiNo || record.upiId,
            dealer: saved.dealerCode || record.dealerCode,
            status: 'synced',
            errorMessage: ''
          });
        } catch (error) {
          const message = error.message || 'Scan could not be synced';
          if (Number(error.status) === 409 && error.data?.smartBinWarning) {
            const smartBinPayload = error.data.smartBinSuggestion || error.data;
            const decision = await openSmartBinSuggestionModal({
              ...smartBinPayload,
              partDescription: outbound.partDescription || outbound.partName || error.data.partDescription || '',
              currentBin: smartBinPayload.currentBin || outbound.binLocation || outbound.bin || '',
              requireReason: false
            });
            if (!decision) {
              outcomes.set(recordKey, { remove: true, status: 'rejected', message: 'Smart bin confirmation cancelled' });
              rejectedCount += 1;
              logs.push({
                partNumber: record.partNumber || record.part,
                upiId: record.upiId,
                dealer: record.dealerCode,
                status: 'rejected',
                errorMessage: 'Smart bin confirmation cancelled'
              });
              continue;
            }
            const decisionAction = String(decision.action || '').trim().toUpperCase();
            const selectedBin = cleanDealerCode(decision.selectedBin || outbound.binLocation || outbound.bin || '');
            outbound.smartBinEnabled = true;
            outbound.smartBinSuggestedBin = cleanDealerCode(decision.suggestedBin || smartBinPayload.suggestedBin || outbound.binLocation || '');
            outbound.smartBinCurrentBin = cleanDealerCode(decision.currentBin || smartBinPayload.currentBin || outbound.binLocation || '');
            outbound.smartBinSelectedBin = selectedBin || cleanDealerCode(outbound.binLocation || '');
            outbound.smartBinExistingBins = Array.isArray(decision.existingBins) ? decision.existingBins : (Array.isArray(smartBinPayload.existingBins) ? smartBinPayload.existingBins : []);
            outbound.smartBinAllowMultipleLocations = smartBinPayload.allowMultipleLocations === undefined
              ? true
              : Boolean(smartBinPayload.allowMultipleLocations);
            outbound.smartBinMaxAllowedLocationsPerPart = Math.max(1, Number.parseInt(String(smartBinPayload.maxAllowedLocationsPerPart || 3), 10) || 3);
            outbound.smartBinReasonRequired = false;
            outbound.smartBinDecision = decisionAction;
            outbound.smartBinReason = decisionAction === 'SAVE_NEW_BIN'
              ? 'User confirmed different bin'
              : 'User selected existing bin';
            outbound.smartBinCheckedAt = String(decision.checkedAt || new Date().toISOString());
            outbound.smartBinDecisionAt = String(decision.decisionAt || new Date().toISOString());
            outbound.smartBinDecisionBy = String(decision.decisionBy || state.user?.name || state.user?.username || state.user?.email || '').trim();
            outbound.smartBinLocationType = decisionAction === 'SAVE_NEW_BIN' ? 'SECONDARY' : 'PRIMARY';
            outbound.smartBinIsSecondaryLocation = decisionAction === 'SAVE_NEW_BIN';
            outbound.allowCrossBinDuplicate = outbound.smartBinIsSecondaryLocation;
            outbound.smartBinAuditTrail = {
              enabled: true,
              decision: outbound.smartBinDecision,
              reason: outbound.smartBinReason,
              suggestedBin: outbound.smartBinSuggestedBin,
              selectedBin: outbound.smartBinSelectedBin,
              currentBin: outbound.smartBinCurrentBin,
              existingBins: outbound.smartBinExistingBins,
              allowMultipleLocations: outbound.smartBinAllowMultipleLocations,
              maxAllowedLocationsPerPart: outbound.smartBinMaxAllowedLocationsPerPart,
              reasonRequired: outbound.smartBinReasonRequired,
              checkedAt: outbound.smartBinCheckedAt,
              decisionAt: outbound.smartBinDecisionAt,
              decisionBy: outbound.smartBinDecisionBy,
              locationType: outbound.smartBinLocationType,
              isSecondaryLocation: outbound.smartBinIsSecondaryLocation
            };
            if (decisionAction === 'USE_EXISTING_BIN') {
              if (selectedBin) {
                outbound.binLocation = selectedBin;
                outbound.bin = selectedBin;
              }
            }
            try {
              const retryResult = await api('/api/scans/process', { method: 'POST', body: outbound, timeoutMs: 20000 });
              const saved = retryResult.scan || outbound;
              outcomes.set(recordKey, { remove: true });
              syncedCount += 1;
              insertedRecords.push(saved);
              logs.push({
                partNumber: saved.partNumber || saved.part || record.partNumber || record.part,
                upiId: saved.upiId || saved.upiNo || record.upiId,
                dealer: saved.dealerCode || record.dealerCode,
                status: 'synced',
                errorMessage: ''
              });
              continue;
            } catch (retryError) {
              const retryMessage = retryError.message || 'Scan could not be synced';
              const retryDuplicate = Number(retryError.status) === 409 || retryError.data?.duplicate || retryError.data?.upiDuplicate;
              if (retryDuplicate) {
                outcomes.set(recordKey, { remove: true });
                duplicateCount += 1;
                logs.push({
                  partNumber: record.partNumber || record.part,
                  upiId: record.upiId,
                  dealer: record.dealerCode,
                  status: 'duplicate',
                  errorMessage: retryMessage
                });
                handleBarcodeDuplicate(record, retryError.data || { message: retryMessage });
              } else {
                outcomes.set(recordKey, { status: 'failed', message: retryMessage });
                failedCount += 1;
                logs.push({
                  partNumber: record.partNumber || record.part,
                  upiId: record.upiId,
                  dealer: record.dealerCode,
                  status: 'failed',
                  errorMessage: retryMessage
                });
              }
              continue;
            }
          }
          const duplicate = Number(error.status) === 409 || error.data?.duplicate || error.data?.upiDuplicate;
          if (duplicate) {
            outcomes.set(recordKey, { remove: true });
            duplicateCount += 1;
            logs.push({
              partNumber: record.partNumber || record.part,
              upiId: record.upiId,
              dealer: record.dealerCode,
              status: 'duplicate',
              errorMessage: message
            });
            handleBarcodeDuplicate(record, error.data || { message });
          } else if (isRetryableTransportError(error)) {
            outcomes.set(recordKey, { status: 'pending', message });
            pendingCount += 1;
            logs.push({
              partNumber: record.partNumber || record.part,
              upiId: record.upiId,
              dealer: record.dealerCode,
              status: 'pending',
              errorMessage: message
            });
          } else {
            const rejected = [400, 404, 422].includes(Number(error.status))
              || ['invalid', 'rejected'].includes(String(error.data?.status || '').toLowerCase());
            outcomes.set(recordKey, rejected ? { remove: true, status: 'rejected', message } : { status: 'failed', message });
            if (rejected) rejectedCount += 1;
            else failedCount += 1;
            logs.push({
              partNumber: record.partNumber || record.part,
              upiId: record.upiId,
              dealer: record.dealerCode,
              status: rejected ? 'rejected' : 'failed',
              errorMessage: message
            });
          }
        }
      }

      const nextQueue = getSyncQueue().flatMap((item) => {
        const itemKey = item.syncKey || item.localId || item.uniqueScanId || item.scanId;
        const outcome = outcomes.get(itemKey);
        if (!outcome) return [item];
        if (outcome.remove) return [];
        return [{
          ...item,
          localStatus: outcome.status,
          syncStatus: outcome.status,
          retryCount: Number(item.retryCount || 0) + 1,
          syncError: outcome.message
        }];
      });
      saveSyncQueue(nextQueue);
      logs.forEach(addSyncLog);

      const syncTime = syncedCount
        ? rememberLastSyncTime(new Date().toISOString())
        : normalizeLastSyncValue(storageGet(scopedStorageKey(LAST_SYNC_KEY)));
      if (syncTime) setText('deviceLastSync', dateTime(syncTime));
      setText('syncTotal', syncedCount);
      const data = {
        success: failedCount === 0,
        message: failedCount
          ? `${failedCount} scan(s) failed. Review the exact reason in Sync Log.`
          : rejectedCount
            ? `${rejectedCount} invalid scan(s) rejected and removed from the pending queue.`
          : pendingCount
            ? `${pendingCount} scan(s) remain pending until the connection is restored.`
            : 'Sync complete',
        insertedRecords,
        insertedCount: syncedCount,
        syncedCount,
        duplicateCount,
        rejectedCount,
        failedCount,
        pendingCount,
        logs,
        completedAt: new Date().toISOString()
      };
      updateSyncBadges(data);
      const remaining = syncCounts();
      const detail = remaining.pending ? 'Pending' : remaining.failed ? 'Failed' : 'Synced';
      const statusOk = !remaining.pending && !remaining.failed;
      setHeaderSyncStatus(detail, statusOk);
      setDashboardSyncStatus(detail, statusOk);
      await refreshAfterSync(data);
      if (!options.silent) toast(data.message, failedCount || rejectedCount ? 'error' : pendingCount ? 'warning' : 'success');
      return data;
    } finally {
      state.syncInProgress = false;
    }
  }

  async function runSync() {
    const queued = enqueueMobileTextQueue();
    if (queued === false) return;
    try {
      const data = await syncPendingQueue({ includeFailed: true });
      if (data && data.success === false) return;
      if (data && !data.skipped) {
        setHeaderSyncStatus(syncCounts().total ? 'Pending' : 'Synced', syncCounts().total === 0);
      }
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  function activeReportType() {
    const selected = $('#reportTypeSelect') ? $('#reportTypeSelect').value : state.lastReportType;
    return REPORT_TITLES[selected] ? selected : '';
  }

  function initialReportType() {
    const requested = new URLSearchParams(window.location.search).get('reportType') || '';
    if (REPORT_TITLES[requested]) return requested;

    try {
      const saved = JSON.parse(localStorage.getItem(REPORT_STATE_KEY) || 'null');
      if (saved && REPORT_TITLES[saved.reportType]) return saved.reportType;
    } catch (error) {
      // A malformed saved preference should not stop the report workspace from opening.
    }

    const current = activeReportType();
    if (current) return current;
    if (REPORT_TITLES[state.lastReportType]) return state.lastReportType;
    return Object.keys(REPORT_TITLES)[0];
  }

  function isProductGroupSummaryReport(reportType = activeReportType()) {
    return reportType === 'product-group-summary';
  }

  function setReportProductGroupSummaryVisible(visible) {
    const summaryCard = $('.report-product-summary-card');
    const previewCard = $('#reportPreviewCard');
    if (summaryCard) summaryCard.hidden = !visible;
    if (previewCard) previewCard.hidden = Boolean(visible);
  }

  function selectedReportFilterKeys(reportType = activeReportType()) {
    const saved = state.reportFilterSettings[reportType];
    const defaults = REPORT_FILTER_DEFAULTS_BY_TYPE[reportType] || REPORT_FILTER_DEFAULTS;
    return new Set((Array.isArray(saved) && saved.length ? saved : defaults).filter(Boolean));
  }

  function applyReportFilterVisibility(reportType = activeReportType()) {
    const selected = selectedReportFilterKeys(reportType);
    const historicalOption = $('#reportFilters [name="comparisonScope"] option[value="historical"]');
    if (historicalOption) {
      const superAdmin = normalizeUiRole(state.user?.role) === 'super_admin';
      historicalOption.hidden = !superAdmin;
      historicalOption.disabled = !superAdmin;
      if (!superAdmin && historicalOption.selected) historicalOption.parentElement.value = 'current';
    }
    $$('[data-report-filter-key]', $('#reportFilters')).forEach((node) => {
      const key = node.dataset.reportFilterKey;
      const visible = selected.has(key);
      node.classList.toggle('hidden', !visible);
      if (!visible) {
        $$('input, select, textarea', node).forEach((field) => {
          if (field.type === 'checkbox' || field.type === 'radio') field.checked = false;
          else field.value = '';
        });
      }
    });
    updateReportButtons();
  }

  function renderReportFilterSettingsList() {
    const list = $('#reportFilterSettingsList');
    if (!list) return;
    const selected = selectedReportFilterKeys();
    list.innerHTML = REPORT_FILTER_OPTIONS.map(([key, label]) => `
      <label>
        <input type="checkbox" value="${escapeHtml(key)}" ${selected.has(key) ? 'checked' : ''}>
        <span>${escapeHtml(label)}</span>
      </label>
    `).join('');
  }

  async function loadReportFilterSettings(reportType = activeReportType(), options = {}) {
    if (!reportType) return;
    if (!options.force && state.reportFilterSettingsLoaded.has(reportType)) {
      applyReportFilterVisibility(reportType);
      return;
    }
    try {
      const data = await api(`/api/report-filter-settings/${encodeURIComponent(reportType)}`);
      state.reportFilterSettings[reportType] = Array.isArray(data.selectedFilters) ? data.selectedFilters : (REPORT_FILTER_DEFAULTS_BY_TYPE[reportType] || REPORT_FILTER_DEFAULTS);
      state.reportFilterSettingsLoaded.add(reportType);
    } catch (error) {
      state.reportFilterSettings[reportType] = REPORT_FILTER_DEFAULTS_BY_TYPE[reportType] || REPORT_FILTER_DEFAULTS;
      console.warn('Report filter settings load failed', error);
    }
    applyReportFilterVisibility(reportType);
  }

  async function saveReportFilterSettings(selectedFilters) {
    const reportType = activeReportType();
    if (!reportType) {
      toast('Select report type first', 'error');
      return;
    }
    const data = await api(`/api/report-filter-settings/${encodeURIComponent(reportType)}`, {
      method: 'POST',
      body: { selectedFilters }
    });
    state.reportFilterSettings[reportType] = Array.isArray(data.selectedFilters) ? data.selectedFilters : selectedFilters;
    state.reportFilterSettingsLoaded.add(reportType);
    applyReportFilterVisibility(reportType);
    saveReportState(false);
    toast('Report filter settings saved');
  }

  function normalizeSmartBinSettings(value = {}) {
    const source = value && typeof value === 'object'
      ? (value.data && typeof value.data === 'object' ? { ...value.data, ...value } : { ...value })
      : {};
    const enabled = source.enabled === undefined ? true : Boolean(source.enabled);
    const allowMultipleLocations = source.allowMultipleLocations === undefined ? true : Boolean(source.allowMultipleLocations);
    const requireReason = source.requireReason === undefined ? true : Boolean(source.requireReason);
    const parsedMax = Number.parseInt(String(source.maxAllowedLocationsPerPart ?? 3), 10);
    const maxAllowedLocationsPerPart = Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 3;
    return { enabled, allowMultipleLocations, requireReason, maxAllowedLocationsPerPart };
  }

  function smartBinSettingsNodes() {
    return {
      enabled: $('#smartBinSuggestionToggle'),
      allowMultipleLocations: $('#smartBinAllowMultipleLocationsToggle'),
      requireReason: $('#smartBinRequireReasonToggle'),
      maxAllowedLocationsPerPart: $('#smartBinMaxLocationsInput'),
      status: $('#smartBinSettingsStatus')
    };
  }

  function renderSmartBinSettingsUi() {
    const { enabled, allowMultipleLocations, requireReason, maxAllowedLocationsPerPart, status } = smartBinSettingsNodes();
    const settings = state.smartBinSettings || { enabled: true, allowMultipleLocations: true, requireReason: true, maxAllowedLocationsPerPart: 3 };
    if (enabled) enabled.checked = Boolean(settings.enabled);
    if (allowMultipleLocations) allowMultipleLocations.checked = Boolean(settings.allowMultipleLocations);
    if (requireReason) requireReason.checked = Boolean(settings.requireReason);
    if (maxAllowedLocationsPerPart) maxAllowedLocationsPerPart.value = String(Number(settings.maxAllowedLocationsPerPart || 3));
    if (status) {
      status.textContent = settings.enabled
        ? `ON${settings.allowMultipleLocations ? ' · Multi-location' : ' · Single-location'}${settings.requireReason ? ' · Reason required' : ' · Reason optional'} · Max ${Number(settings.maxAllowedLocationsPerPart || 3)}`
        : 'OFF';
    }
  }

  async function loadSmartBinSuggestionSettings(options = {}) {
    if (!options.force && state.smartBinSettingsLoaded) {
      renderSmartBinSettingsUi();
      return state.smartBinSettings;
    }
    try {
      const data = await api('/api/settings/smart-bin-suggestion');
      state.smartBinSettings = normalizeSmartBinSettings(data);
      state.smartBinSettingsLoaded = true;
    } catch (error) {
      state.smartBinSettings = { enabled: true, allowMultipleLocations: true, requireReason: true, maxAllowedLocationsPerPart: 3 };
      state.smartBinSettingsLoaded = true;
      if (options.log !== false) console.warn('Smart bin settings load failed', error.message);
    }
    renderSmartBinSettingsUi();
    return state.smartBinSettings;
  }

  async function saveSmartBinSuggestionSettings(nextSettings = {}) {
    if (!isAdminUser()) return state.smartBinSettings;
    const payload = {
      enabled: nextSettings.enabled !== undefined
        ? Boolean(nextSettings.enabled)
        : Boolean($('#smartBinSuggestionToggle')?.checked),
      allowMultipleLocations: nextSettings.allowMultipleLocations !== undefined
        ? Boolean(nextSettings.allowMultipleLocations)
        : Boolean($('#smartBinAllowMultipleLocationsToggle')?.checked),
      requireReason: nextSettings.requireReason !== undefined
        ? Boolean(nextSettings.requireReason)
        : Boolean($('#smartBinRequireReasonToggle')?.checked),
      maxAllowedLocationsPerPart: nextSettings.maxAllowedLocationsPerPart !== undefined
        ? Math.max(1, Number.parseInt(String(nextSettings.maxAllowedLocationsPerPart), 10) || 3)
        : Math.max(1, Number.parseInt(String($('#smartBinMaxLocationsInput')?.value || 3), 10) || 3)
    };
    state.smartBinSettingsSaving = true;
    try {
      const data = await api('/api/settings/smart-bin-suggestion', {
        method: 'POST',
        body: payload
      });
      state.smartBinSettings = normalizeSmartBinSettings(data);
      state.smartBinSettingsLoaded = true;
      toast('Smart bin settings saved');
      return state.smartBinSettings;
    } finally {
      state.smartBinSettingsSaving = false;
      renderSmartBinSettingsUi();
    }
  }

  function normalizeAuthSessionSettings(value = {}) {
    const heartbeatIntervalSeconds = Math.max(5, Math.min(60, Number.parseInt(value.heartbeatIntervalSeconds, 10) || 15));
    const minimumTimeout = Math.max(30, heartbeatIntervalSeconds * 2);
    return {
      automaticRecoveryEnabled: value.automaticRecoveryEnabled !== false,
      heartbeatIntervalSeconds,
      sessionExpiryTimeoutSeconds: Math.max(minimumTimeout, Math.min(3600, Number.parseInt(value.sessionExpiryTimeoutSeconds, 10) || 60)),
      activityMonitoringEnabled: value.activityMonitoringEnabled !== false
    };
  }

  function renderAuthSessionSettings() {
    const settings = state.sessionSettings;
    const enabled = $('#sessionRecoveryEnabled');
    const heartbeat = $('#sessionHeartbeatInterval');
    const timeout = $('#sessionExpiryTimeout');
    const monitoring = $('#sessionActivityMonitoring');
    const status = $('#sessionSettingsStatus');
    if (enabled) enabled.checked = settings.automaticRecoveryEnabled;
    if (heartbeat) heartbeat.value = String(settings.heartbeatIntervalSeconds);
    if (timeout) timeout.value = String(settings.sessionExpiryTimeoutSeconds);
    if (monitoring) monitoring.checked = settings.activityMonitoringEnabled;
    if (status) {
      status.textContent = `${settings.automaticRecoveryEnabled ? 'Automatic recovery enabled' : 'Automatic recovery disabled'} · ${settings.heartbeatIntervalSeconds} second heartbeat · session stays active until logout`;
    }
  }

  async function loadAuthSessionSettings(options = {}) {
    if (normalizeUiRole(state.user?.role) !== 'super_admin') return state.sessionSettings;
    if (!options.force && state.sessionSettingsLoaded) {
      renderAuthSessionSettings();
      return state.sessionSettings;
    }
    const data = await api('/api/settings/auth-session');
    state.sessionSettings = normalizeAuthSessionSettings(data);
    state.sessionSettingsLoaded = true;
    renderAuthSessionSettings();
    return state.sessionSettings;
  }

  async function saveAuthSessionSettings() {
    if (normalizeUiRole(state.user?.role) !== 'super_admin') return state.sessionSettings;
    const payload = normalizeAuthSessionSettings({
      automaticRecoveryEnabled: $('#sessionRecoveryEnabled')?.checked,
      heartbeatIntervalSeconds: $('#sessionHeartbeatInterval')?.value,
      sessionExpiryTimeoutSeconds: $('#sessionExpiryTimeout')?.value,
      activityMonitoringEnabled: $('#sessionActivityMonitoring')?.checked
    });
    const data = await api('/api/settings/auth-session', { method: 'POST', body: payload });
    state.sessionSettings = normalizeAuthSessionSettings(data);
    state.sessionSettingsLoaded = true;
    renderAuthSessionSettings();
    if (state.sessionSettings.activityMonitoringEnabled) {
      startAuthSessionHeartbeat(state.sessionSettings.heartbeatIntervalSeconds);
    } else {
      stopAuthSessionHeartbeat();
    }
    toast('Session recovery settings saved');
    return state.sessionSettings;
  }

  function smartBinPromptNodes() {
    return {
      modal: $('#smartBinSuggestionModal'),
      title: $('#smartBinSuggestionTitle'),
      message: $('#smartBinSuggestionMessage'),
      bins: $('#smartBinExistingBins'),
      selectWrap: $('#smartBinExistingBinSelectWrap'),
      select: $('#smartBinExistingBinSelect'),
      useExisting: $('#smartBinUseExistingBtn'),
      saveNew: $('#smartBinSaveNewBtn'),
      cancel: $('#smartBinCancelBtn')
    };
  }

  function closeSmartBinSuggestionModal(result = null) {
    const { modal } = smartBinPromptNodes();
    if (modal) modal.classList.add('hidden');
    const resolve = smartBinPromptResolver;
    smartBinPromptResolver = null;
    smartBinPromptPayload = null;
    if (resolve) resolve(result);
  }

  function smartBinExistingBinMarkup(existingBins = [], selectedBin = '') {
    if (!Array.isArray(existingBins) || !existingBins.length) {
      return '<div class="muted smart-bin-empty">No existing bin locations found.</div>';
    }
    const selected = cleanDealerCode(selectedBin || (existingBins[0] && existingBins[0].binLocation) || '');
    return existingBins.map((bin) => {
      const binLocation = cleanDealerCode(bin.binLocation || '');
      const active = binLocation === selected;
      return `
      <button type="button" class="smart-bin-bin-row${active ? ' active' : ''}" data-bin="${escapeHtml(binLocation)}" aria-pressed="${active ? 'true' : 'false'}">
        <strong>${escapeHtml(bin.binLocation || '-')} ${bin.locationType ? `<span class="smart-bin-location-type">${escapeHtml(bin.locationType)}</span>` : ''}</strong>
        <span>Qty ${escapeHtml(wholeNumber(bin.qty || 0))}${bin.createdBy ? ` · ${escapeHtml(bin.createdBy)}` : ''}${bin.reason ? ` · ${escapeHtml(bin.reason)}` : ''}</span>
      </button>
    `;
    }).join('');
  }

  function selectSmartBinExistingBin(selectedBin) {
    const { bins, select } = smartBinPromptNodes();
    const selected = cleanDealerCode(selectedBin || '');
    if (!selected) return;
    if (select) select.value = selected;
    smartBinPromptPayload = {
      ...(smartBinPromptPayload || {}),
      selectedBin: selected
    };
    if (bins) {
      $$('#smartBinExistingBins [data-bin]').forEach((row) => {
        const active = cleanDealerCode(row.dataset.bin || '') === selected;
        row.classList.toggle('active', active);
        row.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }
    refreshSmartBinActionLabels(smartBinPromptPayload || {});
  }

  function refreshSmartBinActionLabels(payload = {}) {
    const { useExisting, saveNew, select } = smartBinPromptNodes();
    const existingBin = cleanDealerCode((select && select.value) || payload.selectedBin || payload.existingBin || payload.suggestedBin || payload.primaryBin || '');
    const newBin = cleanDealerCode(payload.newBin || payload.currentBin || payload.binLocation || '');
    if (useExisting) useExisting.textContent = payload.promptOnLastBin ? `Save in ${existingBin === payload.lastBin ? 'same' : 'selected'} bin ${existingBin}` : existingBin ? `Scan in ${existingBin}` : 'Scan in Existing Bin';
    if (saveNew) saveNew.textContent = payload.promptOnLastBin ? `Save in different bin ${newBin}` : newBin ? `Continue with ${newBin}` : 'Continue with Current Bin';
  }

  function renderSmartBinSuggestionModal(payload = {}) {
    const { modal, title, message, bins, selectWrap, select, useExisting } = smartBinPromptNodes();
    if (!modal) return;
    const existingBins = Array.isArray(payload.existingBins) ? payload.existingBins : [];
    const suggestedBin = cleanDealerCode(payload.suggestedBin || (existingBins[0] && existingBins[0].binLocation) || payload.currentBin || '');
    const currentBin = cleanDealerCode(payload.currentBin || '');
    const partNumber = cleanDealerCode(payload.partNumber || '');
    const partDescription = cleanDealerCode(payload.partDescription || payload.partName || '');
    const primaryBin = cleanDealerCode(payload.primaryBin || suggestedBin || currentBin || (existingBins[0] && existingBins[0].binLocation) || '');
    const showSelect = existingBins.length > 1;
    const existingBin = cleanDealerCode(payload.existingBin || suggestedBin || primaryBin || '');
    const newBin = cleanDealerCode(payload.newBin || currentBin || '');
    const promptTitle = cleanDealerCode(payload.promptTitle || 'PART ALREADY AVAILABLE IN OTHER BIN');
    smartBinPromptPayload = {
      ...payload,
      suggestedBin,
      currentBin,
      primaryBin,
      existingBins,
      partDescription,
      existingBin,
      newBin,
      selectedBin: cleanDealerCode(payload.selectedBin || suggestedBin || existingBin || ''),
      promptTitle
    };
    if (title) {
      title.textContent = promptTitle;
    }
    if (message) {
      message.textContent = clean(payload.message || '') || `PART ${partNumber || '-'} IS AVAILABLE IN BIN ${existingBin || '-'}\n\nWill you continue scanning in ${existingBin || '-'} or continue with ${newBin || 'this bin'}?`;
    }
    if (bins) {
      bins.innerHTML = smartBinExistingBinMarkup(existingBins, smartBinPromptPayload.selectedBin);
      $$('#smartBinExistingBins [data-bin]').forEach((row) => {
        row.addEventListener('click', () => selectSmartBinExistingBin(row.dataset.bin || ''));
      });
    }
    if (selectWrap) selectWrap.classList.toggle('hidden', !showSelect);
    if (select) {
      select.innerHTML = existingBins.map((bin) => `<option value="${escapeHtml(bin.binLocation)}">${escapeHtml(bin.binLocation)} · Qty ${escapeHtml(wholeNumber(bin.qty || 0))}</option>`).join('');
      select.value = cleanDealerCode(payload.selectedBin || suggestedBin || (existingBins[0] ? existingBins[0].binLocation : ''));
      select.onchange = () => selectSmartBinExistingBin(select.value || '');
    }
    if (useExisting) useExisting.hidden = !existingBin;
    refreshSmartBinActionLabels(smartBinPromptPayload || {});
    modal.classList.remove('hidden');
  }

  function openSmartBinSuggestionModal(payload = {}) {
    const { modal } = smartBinPromptNodes();
    if (!modal) return Promise.resolve(null);
    if (smartBinPromptResolver) closeSmartBinSuggestionModal(null);
    renderSmartBinSuggestionModal(payload);
    return new Promise((resolve) => {
      smartBinPromptResolver = resolve;
    });
  }

  async function resolveSmartBinSuggestionAction(action, payload = {}) {
    const { select } = smartBinPromptNodes();
    const currentBin = cleanDealerCode(payload.currentBin || '');
    const selectedBin = cleanDealerCode((select && select.value) || payload.suggestedBin || currentBin || '');
    const useExisting = action === 'USE_EXISTING_BIN';
    const saveNew = action === 'SAVE_NEW_BIN';

    if (!useExisting && !saveNew) {
      closeSmartBinSuggestionModal(null);
      return null;
    }

    const finalBin = useExisting ? selectedBin : currentBin;
    const decision = {
      action,
      currentBin,
      selectedBin: finalBin,
      suggestedBin: cleanDealerCode(payload.suggestedBin || payload.primaryBin || selectedBin || ''),
      existingBins: Array.isArray(payload.existingBins) ? payload.existingBins : [],
      decisionBy: String(state.user?.name || state.user?.username || state.user?.email || '').trim(),
      decisionAt: new Date().toISOString(),
      checkedAt: payload.checkedAt || new Date().toISOString()
    };
    if (finalBin) {
      const barcodeBin = $('#barcodeBinLocation');
      if (barcodeBin) barcodeBin.value = finalBin;
      localStorage.setItem(BARCODE_LAST_BIN_KEY, finalBin);
    }
    closeSmartBinSuggestionModal(decision);
    return decision;
  }

  function openReportFilterSettings() {
    if (!activeReportType()) {
      toast('Select report type first', 'error');
      return;
    }
    renderReportFilterSettingsList();
    renderReportColumnSettingsList();
    $('#reportFilterSettingsModal')?.classList.remove('hidden');
  }

  function closeReportFilterSettings() {
    $('#reportFilterSettingsModal')?.classList.add('hidden');
  }

  function readReportColumnSettings() {
    try {
      return JSON.parse(localStorage.getItem(REPORT_COLUMN_SETTINGS_KEY) || '{}') || {};
    } catch (error) {
      return {};
    }
  }

  function saveReportColumnSettings(reportType, selectedColumns) {
    const settings = readReportColumnSettings();
    if (Array.isArray(selectedColumns)) settings[reportType] = Array.from(new Set(selectedColumns.filter(Boolean)));
    else delete settings[reportType];
    localStorage.setItem(REPORT_COLUMN_SETTINGS_KEY, JSON.stringify(settings));
  }

  function saveVisibleReportColumnsFromSettings() {
    const boxes = $$('#reportColumnSettingsList input[type="checkbox"]');
    // Filter settings can be saved before a report has been loaded, when no
    // column list exists yet.
    if (!boxes.length) return true;
    const selected = boxes.filter((box) => box.checked).map((box) => box.value);
    if (!selected.length) {
      toast('Select at least one report field', 'error');
      return false;
    }
    saveReportColumnSettings(activeReportType(), selected);
    // Re-render from the stored selection, not only the open modal state, so
    // the same columns stay hidden after a report reload or browser restart.
    rerenderCurrentReportTable();
    return true;
  }

  function savedReportColumnKeys(reportType = activeReportType()) {
    if (reportType === 'partwise-inventory-audit' && localStorage.getItem('dakshPartInventoryFormatV4') !== 'done') {
      saveReportColumnSettings(reportType, null);
      localStorage.setItem('dakshPartInventoryFormatV4', 'done');
    }
    const settings = readReportColumnSettings();
    const keys = settings[reportType];
    if (!Array.isArray(keys) || !keys.length) return null;

    // Existing users can have a saved layout created before the permanent
    // historical-inward columns existed. Add them once, then respect every
    // later user choice (including explicitly hiding either column).
    if (reportType === 'partwise-inventory-audit') {
      const migrationKey = 'daksh_partwise_historical_inward_columns_v1';
      if (localStorage.getItem(migrationKey) !== 'done') {
        const required = ['actualInwardScannedQty', 'actualInwardScannedDlcValue'];
        const merged = [...keys];
        const inwardIndex = merged.indexOf('inwardQty');
        required.slice().reverse().forEach((key) => {
          if (!merged.includes(key)) merged.splice(inwardIndex >= 0 ? inwardIndex + 1 : merged.length, 0, key);
        });
        settings[reportType] = merged;
        localStorage.setItem(REPORT_COLUMN_SETTINGS_KEY, JSON.stringify(settings));
        localStorage.setItem(migrationKey, 'done');
        return merged;
      }
    }
    return keys;
  }

  function baseReportColumns(columns, rows) {
    return columns && columns.length ? columns : columnsForRows(rows);
  }

  function defaultReportColumnLimit(reportType = activeReportType()) {
    return ['category-wise-variance-summary', 'partwise-inventory-audit', 'stock-summary'].includes(reportType) ? 0 : 18;
  }

  function defaultReportColumns(available, reportType = activeReportType(), defaultLimit = defaultReportColumnLimit(reportType)) {
    return (available || []).slice(0, defaultLimit || (available || []).length);
  }

  function reportColumnsForDisplay(columns, rows, reportType = activeReportType(), defaultLimit = 18) {
    const available = baseReportColumns(columns, rows);
    const selected = savedReportColumnKeys(reportType);
    const visible = selected
      ? available.filter((column, index) => selected.includes(reportColumnKey(column, index)))
      : defaultReportColumns(available, reportType, defaultLimit);
    return applyReportColumnOrder(visible.length ? visible : defaultReportColumns(available, reportType, defaultLimit), reportType);
  }

  function currentReportColumnKeys(reportType = activeReportType()) {
    const rendered = $$('#reportHead th[data-col-key]').map((th) => th.dataset.colKey).filter(Boolean);
    if (rendered.length) return rendered;
    const saved = savedReportColumnKeys(reportType);
    return saved && saved.length ? saved : null;
  }

  function rerenderCurrentReportTable() {
    if (state.reportTableRows.length || state.reportTableColumns.length) {
      renderReportTable(state.reportTableColumns, state.reportTableRows, state.reportTableTotalRows, state.reportTableGrandTotal, activeReportType());
    }
  }

  function renderReportColumnSettingsList() {
    const list = $('#reportColumnSettingsList');
    if (!list) return;
    const reportType = activeReportType();
    const available = baseReportColumns(state.reportTableColumns, state.reportTableRows);
    const selected = savedReportColumnKeys(reportType);
    const selectedSet = new Set(selected || defaultReportColumns(available, reportType).map((column, index) => reportColumnKey(column, index)));
    list.innerHTML = available.map((column, index) => {
      const key = reportColumnKey(column, index);
      const label = column.header || key;
      return `
        <label>
          <input type="checkbox" value="${escapeHtml(key)}" ${selectedSet.has(key) ? 'checked' : ''}>
          <span>${escapeHtml(label)}</span>
        </label>
      `;
    }).join('') || '<p class="muted">Submit a report first, then choose fields.</p>';
  }

  function openReportColumnSettings() {
    openReportFilterSettings();
  }

  function closeReportColumnSettings() {
    closeReportFilterSettings();
  }

  function compactParams(params) {
    return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== ''));
  }

  function reportFilterValue(value) {
    const text = String(value || '').trim();
    return /^all(\s|$)/i.test(text) ? '' : text;
  }

  function normalizeReportDealerCode(value) {
    const raw = String(value || '').trim();
    const code = cleanDealerCode(raw);
    if (!code || code === 'ALL') return '';
    if (/^(SELECT DEALER|ALL DEALERS|ACTIVE AUDIT|DEALER CODE)$/.test(code)) return '';
    const exactDealer = state.dealers.find((dealer) => cleanDealerCode(dealer.dealerCode) === code);
    if (exactDealer?.dealerCode) return cleanDealerCode(exactDealer.dealerCode);
    const leadingCode = raw.match(/^([A-Za-z0-9_]{3,})\b/);
    if (leadingCode) {
      const leading = cleanDealerCode(leadingCode[1]);
      const leadingDealer = state.dealers.find((dealer) => cleanDealerCode(dealer.dealerCode) === leading);
      if (leadingDealer?.dealerCode) return cleanDealerCode(leadingDealer.dealerCode);
      if (!/^(SELECT|ALL|ACTIVE|DEALER)$/.test(leading)) return leading;
    }
    return code;
  }

  function selectedReportDealerCode() {
    const form = $('#reportFilters');
    const dealerSelect = $('[name="dealerCode"]', form);
    const candidates = [
      dealerSelect?.value || '',
      selectedOptionText(dealerSelect),
      selectedDashboardDealerCode(),
      state.dashboardDealerCode || '',
      activeDealerId(),
      state.activeAudit?.dealerCode || '',
      currentDealerCode()
    ];
    const selectedDealerCode = candidates.map(normalizeReportDealerCode).find(Boolean) || '';
    const selectedDealer = state.dealers.find((dealer) => cleanDealerCode(dealer.dealerCode) === selectedDealerCode);
    return selectedDealer?.dealerCode || selectedDealerCode || '';
  }

  function syncReportDealerSelection() {
    const form = $('#reportFilters');
    const dealerSelect = $('[name="dealerCode"]', form);
    const dealerCode = selectedReportDealerCode();
    if (dealerSelect && dealerCode && normalizeReportDealerCode(dealerSelect.value) !== dealerCode) {
      setDealerSelectValue(dealerSelect, dealerCode);
      syncDealerSelectDisplay(dealerSelect);
    }
    return dealerCode;
  }

  function reportParams() {
    const form = $('#reportFilters');
    const formData = formObject(form);
    const reportType = activeReportType();
    const dealerCode = syncReportDealerSelection();
    const params = compactParams({
      reportType,
      dealerCode,
      auditId: reportFilterValue(formData.auditId),
      auditDate: reportFilterValue(formData.auditDate),
      fromDate: reportFilterValue(formData.fromDate),
      toDate: reportFilterValue(formData.toDate),
      category: reportFilterValue(formData.category),
      productCategory: ['category-wise-variance-summary', 'partwise-inventory-audit', 'stock-summary', 'movement_wise_stock_analysis'].includes(reportType) ? reportFilterValue(formData.category) : undefined,
      model: reportFilterValue(formData.model),
      year: reportFilterValue(formData.year),
      partNumber: reportFilterValue(formData.partNumber),
      productGroup: reportFilterValue(formData.productGroup),
      partSubGroup: reportFilterValue(formData.partSubGroup),
      binLocation: reportFilterValue(formData.binLocation || formData.bin),
      movementStatus: reportFilterValue(formData.movementStatus),
      scanType: reportFilterValue(formData.scanType),
      scanStatus: reportFilterValue(formData.scanStatus),
      userName: reportFilterValue(formData.userName),
      syncStatus: reportFilterValue(formData.syncStatus),
      upiRawQr: reportFilterValue(formData.upiRawQr),
      role: reportFilterValue(formData.role),
      deviceName: reportFilterValue(formData.deviceName),
      deviceId: reportFilterValue(formData.deviceId),
      entryMode: reportFilterValue(formData.entryMode),
      entryChannel: reportFilterValue(formData.entryChannel),
      entrySource: reportFilterValue(formData.entrySource),
      verificationStatus: reportFilterValue(formData.verificationStatus),
      comparisonScope: reportFilterValue(formData.comparisonScope),
      newPartSource: reportFilterValue(formData.newPartSource),
      action: reportFilterValue(formData.action),
      status: reportFilterValue(formData.status),
      varianceType: reportFilterValue(formData.varianceType),
      showFullMasterWithZeroScan: formData.showFullMasterWithZeroScan === 'on' && formData.showScannedPartsOnly !== 'on' ? 'on' : undefined
    });
    return params;
  }

  function reportPath(format) {
    const paramsObject = reportParams();
    const params = new URLSearchParams();
    Object.entries(paramsObject).forEach(([key, value]) => {
      if (key !== 'reportType') params.set(key, value);
    });
    params.delete('testScanMode');
    if (format) {
      const reportType = paramsObject.reportType || activeReportType();
      if (!['stock-summary', 'movement_wise_stock_analysis'].includes(reportType)) {
        const selectedColumns = currentReportColumnKeys(reportType);
        if (selectedColumns && selectedColumns.length) params.set('columns', selectedColumns.join(','));
      }
    }
    if (format) params.set('format', format);
    if (!format) {
      const reportType = paramsObject.reportType || activeReportType();
      params.set('page', reportType === 'local-parts' ? String(state.localPartsReportPage || 1) : '1');
      params.set('limit', reportType === 'local-parts' ? '50' : '100');
    }
    const query = params.toString();
    const url = `/api/reports/${paramsObject.reportType || activeReportType()}${query ? `?${query}` : ''}`;
    return url;
  }

  function reportCacheKey(url, reportType = activeReportType()) {
    const user = state.user || {};
    const permissionContext = JSON.stringify({
      userId: String(user.id || user._id || user.username || ''),
      role: normalizeUiRole(user.role),
      assignedDealers: (state.assignedDealers || []).map((dealer) => cleanDealerCode(dealer.dealerCode || dealer.code || dealer.id || dealer)).sort(),
      effectiveAccess: state.effectiveAccess || {}
    });
    const parsed = new URL(url, window.location.origin);
    parsed.searchParams.delete('refresh');
    parsed.searchParams.delete('_');
    return `${permissionContext}|${reportType || ''}|${parsed.pathname}?${parsed.searchParams.toString()}`;
  }

  function rememberReportCache(key, data) {
    if (!key || !data) return;
    state.reportCache.set(key, {
      data,
      savedAt: Date.now()
    });
    if (state.reportCache.size > 12) {
      const oldestKey = state.reportCache.keys().next().value;
      state.reportCache.delete(oldestKey);
    }
  }

  function cachedReport(key) {
    const entry = state.reportCache.get(key);
    if (!entry) return null;
    if (Date.now() - Number(entry.savedAt || 0) >= 300000) {
      state.reportCache.delete(key);
      return null;
    }
    return entry.data || null;
  }

  function movementWiseSummaryValue(summary = {}, keys = []) {
    const key = keys.find((item) => summary[item] !== undefined && summary[item] !== null && summary[item] !== '');
    return key ? summary[key] : 0;
  }

  function renderMovementWiseStockSummary(summary = {}, reportType = activeReportType()) {
    const panel = $('#movementWiseStockSummary');
    if (!panel) return;
    if (reportType === 'new-part-identification') {
      panel.innerHTML = [
        ['Potential New Parts', wholeNumber(summary.potentialNewParts || 0)],
        ['Pending Verification', wholeNumber(summary.pendingVerification || 0)],
        ['Not Yet Checked', wholeNumber(summary.notYetChecked || 0)],
        ['Potential Inward Qty', wholeNumber(summary.potentialNewQuantity || 0)]
      ].map(([label, value]) => `<div class="metric mini"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join('');
      panel.hidden = false;
      return;
    }
    if (reportType === 'local-parts') {
      const cards = [
        ['Total Entries', wholeNumber(movementWiseSummaryValue(summary, ['totalRows']))],
        ['Total Quantity', localPartQuantity(movementWiseSummaryValue(summary, ['grandTotalQuantity']))],
        ['Total MRP Value', money2(movementWiseSummaryValue(summary, ['grandTotalMrpValue']))],
        ['Total DLC Value', money2(movementWiseSummaryValue(summary, ['grandTotalDlcValue']))]
      ];
      panel.innerHTML = cards.map(([label, value]) => `
        <div class="metric mini">
          <span>${escapeHtml(label)}</span>
          <strong>${escapeHtml(value)}</strong>
        </div>
      `).join('');
      panel.hidden = false;
      return;
    }
    if (reportType !== 'movement_wise_stock_analysis') {
      panel.hidden = true;
      panel.innerHTML = '';
      return;
    }
    const cards = [
      ['Total Parts', wholeNumber(movementWiseSummaryValue(summary, ['totalParts', 'totalRows']))],
      ['Fast Moving Parts', wholeNumber(movementWiseSummaryValue(summary, ['fastMovingParts', 'fastMovingCount']))],
      ['Slow Moving Parts', wholeNumber(movementWiseSummaryValue(summary, ['slowMovingParts', 'slowMovingCount']))],
      ['Dead Stock Parts', wholeNumber(movementWiseSummaryValue(summary, ['deadStockParts', 'deadStockCount']))],
      ['Critical Shortage Parts', wholeNumber(movementWiseSummaryValue(summary, ['criticalShortageParts', 'criticalShortageCount']))],
      ['Excess Stock Parts', wholeNumber(movementWiseSummaryValue(summary, ['excessStockParts', 'excessStockCount']))],
      ['Total Stock Value', money2(movementWiseSummaryValue(summary, ['totalStockValue']))],
      ['Dead Stock Value', money2(movementWiseSummaryValue(summary, ['deadStockValue', 'totalDeadStockValue']))],
      ['Excess Stock Value', money2(movementWiseSummaryValue(summary, ['excessStockValue', 'totalExcessStockValue']))]
    ];
    panel.innerHTML = cards.map(([label, value]) => `
      <div class="metric mini">
        <span>${escapeHtml(label)}</span>
        <strong>${escapeHtml(value)}</strong>
      </div>
    `).join('');
    panel.hidden = false;
  }

  function applyReportData(data, reportType = activeReportType()) {
    $('#reportTitle').textContent = data.title || REPORT_TITLES[reportType];
    const rows = data.rows || [];
    const totalRows = Number(data.totalRows || rows.length || 0);
    state.reportTableSummary = data.summary || null;
    state.reportTableSections = data.sections || null;
    renderMovementWiseStockSummary(data.summary || {}, reportType);
    renderReportTable(data.columns || [], rows, data.totalRows, data.grandTotal, reportType);
    const localPagination = $('#localPartsReportPagination');
    if (reportType === 'local-parts') {
      state.localPartsReportStale = false;
      state.localPartsReportPage = Number(data.pagination?.page || 1);
      state.localPartsReportTotalPages = Number(data.pagination?.totalPages || 1);
      if (localPagination) localPagination.hidden = false;
      setText('localPartsReportPageInfo', `Page ${state.localPartsReportPage} of ${state.localPartsReportTotalPages}`);
      if ($('#localPartsReportPrev')) $('#localPartsReportPrev').disabled = state.localPartsReportPage <= 1;
      if ($('#localPartsReportNext')) $('#localPartsReportNext').disabled = state.localPartsReportPage >= state.localPartsReportTotalPages;
    } else if (localPagination) {
      localPagination.hidden = true;
    }
    const message = $('#reportMessage');
    if (message) {
      message.className = rows.length ? 'form-message success' : 'form-message error';
      message.textContent = rows.length
        ? `Report loaded${totalRows > rows.length ? ` - showing ${wholeNumber(rows.length)} of ${wholeNumber(totalRows)} rows` : ` - ${wholeNumber(rows.length)} rows`}.`
        : (data.message || 'No report data found for selected filter');
    }
    state.reportLoaded = true;
    state.reportHasRun = true;
  }

  function partsRefreshTemplatePath() {
    const paramsObject = reportParams();
    const params = new URLSearchParams();
    Object.entries(paramsObject).forEach(([key, value]) => {
      if (key !== 'reportType') params.set(key, value);
    });
    params.delete('testScanMode');
    const query = params.toString();
    return `/api/reports/parts-inventory-refresh-template.csv${query ? `?${query}` : ''}`;
  }

  function partsRefreshTemplatePreviewPath() {
    const paramsObject = reportParams();
    const params = new URLSearchParams();
    Object.entries(paramsObject).forEach(([key, value]) => {
      if (key !== 'reportType') params.set(key, value);
    });
    params.delete('testScanMode');
    const query = params.toString();
    return `/api/reports/parts-inventory-refresh-template${query ? `?${query}` : ''}`;
  }

  function validateReportSelection(showToast = false) {
    const params = reportParams();
    const missingDealerMessage = 'Select dealer code first to load report automatically.';
    if (params.reportType && !params.dealerCode) {
      const box = $('#reportMessage');
      if (box) {
        box.className = 'form-message error';
        box.textContent = missingDealerMessage;
      }
      if (showToast) toast(missingDealerMessage, 'error');
      return false;
    }
    const box = $('#reportMessage');
    if (box && /select dealer code first/i.test(box.textContent || '')) {
      box.className = 'form-message';
      box.textContent = 'Select filters to load report automatically.';
    }
    return true;
  }

  function cancelScheduledReportLoad() {
    clearTimeout(state.reportAutoLoadTimer);
    state.reportAutoLoadTimer = null;
  }

  function scheduleReportLoad(delay = 350, pendingMessage = 'Applying filters...', options = {}) {
    const { autoDownloadExcel = false } = options;
    cancelScheduledReportLoad();
    const params = reportParams();
    if (!params.reportType) return;
    if (!params.dealerCode) {
      resetReportPreview('Select dealer code first to load report automatically.');
      updateReportButtons();
      return;
    }
    syncReportDealerSelection();
    if (state.reportAbortController) state.reportAbortController.abort();
    const message = $('#reportMessage');
    if (message) {
      message.className = 'form-message loading';
      message.textContent = pendingMessage;
    }
    updateReportButtons();
    if (state.reportAbortController) {
      state.reportAbortController.abort('new-report-scheduled');
    }
    const scheduledReportType = params.reportType;
    state.reportAutoLoadTimer = setTimeout(async () => {
      state.reportAutoLoadTimer = null;
      try {
        await loadReport();
        if (autoDownloadExcel && activeReportType() === scheduledReportType && state.reportLoaded) {
          await downloadActiveReportExcel({ silent: true });
        }
      } catch (error) {
        toast(error.message, 'error');
      }
    }, delay);
  }

  function syncReportDealerAfterDealerRefresh() {
    const form = $('#reportFilters');
    if (!form || !$('#reports')?.classList.contains('active')) return;
    const dealerCode = syncReportDealerSelection();
    const dealerSelect = $('[name="dealerCode"]', form);
    if (dealerCode && dealerSelect && normalizeReportDealerCode(dealerSelect.value) !== cleanDealerCode(dealerCode)) {
      setDealerSelectValue(dealerSelect, dealerCode);
      syncDealerSelectDisplay(dealerSelect);
    }
    if (!dealerCode || !activeReportType()) return;
    const message = $('#reportMessage');
    if (message && /select dealer code first/i.test(message.textContent || '')) {
      resetReportPreview('Select filters to load report automatically.');
    }
    if (!state.reportLoading && !state.reportLoaded) {
      scheduleReportLoad(220, 'Loading report...');
    }
  }

  function queueDashboardRefresh(delay = 450) {
    // Coalesce realtime notifications, then respect the five-minute refresh
    // window. Operators can always bypass it with the Refresh button.
    clearTimeout(state.dashboardRefreshTimer);
    state.dashboardRefreshTimer = setTimeout(() => {
      state.dashboardRefreshTimer = null;
      if (!$('#dashboard')?.classList.contains('active')) {
        return;
      }
      const remaining = 60000 - (Date.now() - state.dashboardLastLoadedAt);
      if (state.dashboardLoaded && remaining > 0) {
        state.dashboardRefreshTimer = setTimeout(() => {
          state.dashboardRefreshTimer = null;
          if (!document.hidden && $('#dashboard')?.classList.contains('active')) loadDashboard().catch((error) => console.warn('[DASHBOARD] realtime refresh failed', error));
        }, remaining);
        return;
      }
      loadDashboard().catch((error) => console.warn('[DASHBOARD] realtime refresh failed', error));
    }, Math.max(100, Number(delay) || 450));
  }

  function setScanFormSubmitting(form, submitting) {
    if (!form) return;
    form.dataset.submitting = submitting ? 'true' : 'false';
    const submitButton = form.id === 'localPartForm' ? $('#localPartSaveBtn') : $('button[type="submit"]', form);
    if (!submitButton) return;
    if (submitting) {
      submitButton.dataset.idleText = submitButton.textContent;
      submitButton.textContent = 'Saving...';
      submitButton.disabled = true;
    } else {
      submitButton.textContent = submitButton.dataset.idleText || 'Save Manual Scan';
      submitButton.disabled = false;
    }
  }

  function reportDownloadName(extension) {
    const reportType = activeReportType();
    if (isProductGroupSummaryReport(reportType)) {
      return `Product_Group_Summary.${extension}`;
    }
    return `${(REPORT_TITLES[reportType] || 'Report').replace(/\s+/g, '_')}.${extension}`;
  }

  async function downloadActiveReportExcel(options = {}) {
    const { silent = false } = options;
    if (state.reportExcelDownloading) return false;
    if (!validateReportSelection(!silent)) return false;
    if (isProductGroupSummaryReport()) {
      await exportProductGroupSummary();
      return true;
    }
    state.reportExcelDownloading = true;
    updateReportButtons();
    try {
      await downloadGet(reportPath('excel'), reportDownloadName('xlsx'));
      return true;
    } finally {
      state.reportExcelDownloading = false;
      updateReportButtons();
    }
  }

  function updateReportButtons() {
    const reportType = activeReportType();
    const canShow = Boolean(reportType) && validateReportSelection(false);
    const isCsvReport = CSV_REPORT_TYPES.has(reportType);
    const blocksPdfEmail = NO_PDF_EMAIL_REPORT_TYPES.has(reportType);
    const auditPackDealerCode = auditPackDealerCodeValue();
    const auditPackButton = $('#downloadCompleteAuditPackBtn');
    $('#reportShow').disabled = !canShow || state.reportLoading;
    $('#reportRefresh').disabled = !canShow || state.reportLoading;
    $('#reportExcel').disabled = isCsvReport || !canShow || state.reportLoading || state.reportExcelDownloading;
    if ($('#reportPdf')) $('#reportPdf').disabled = isCsvReport || blocksPdfEmail || !state.reportLoaded || state.reportLoading;
    if ($('#reportPrint')) $('#reportPrint').disabled = !state.reportLoaded || state.reportLoading;
    if ($('#reportEmail')) $('#reportEmail').disabled = isCsvReport || blocksPdfEmail || !state.reportLoaded || state.reportLoading;
    if (auditPackButton) {
      const hasPermittedReports = normalizeUiRole(state.user?.role) !== 'mobile_user' && auditPackPermittedReportKeys().size > 0;
      auditPackButton.classList.toggle('hidden', !hasPermittedReports);
      auditPackButton.disabled = !auditPackDealerCode || !hasPermittedReports || state.auditPackInProgress;
      auditPackButton.title = state.auditPackInProgress
        ? 'Generating audit pack...'
        : (auditPackDealerCode ? 'Download selected permitted reports' : 'Select a dealer code first');
    }
    updateAuditPackGenerateButton();
  }

  function auditPackDealerCodeValue() {
    const dealerCode = cleanDealerCode(
      ($('#reportFilters') && formObject($('#reportFilters')).dealerCode) ||
      (state.activeAudit && state.activeAudit.dealerCode) ||
      activeDealerId() ||
      ''
    );
    return dealerCode === 'ALL' ? '' : dealerCode;
  }

  function auditPackStorageKey() {
    return userScopedStorageKey(AUDIT_PACK_STORAGE_KEY);
  }

  function defaultAuditPackSettings() {
    return {
      reports: [],
      extras: []
    };
  }

  function normalizeAuditPackSettings(settings = {}) {
    const selectedReports = Array.isArray(settings.reports)
      ? settings.reports
      : Object.entries(settings)
        .filter(([key, value]) => AUDIT_PACK_REPORT_KEYS.has(key) && (value === true || value === 'true' || value === 1 || value === '1'))
        .map(([key]) => key);
    const selectedExtras = Array.isArray(settings.extras)
      ? settings.extras
      : Object.entries(settings)
        .filter(([key, value]) => AUDIT_PACK_EXTRA_KEYS.has(key) && (value === true || value === 'true' || value === 1 || value === '1'))
        .map(([key]) => key);
    const permitted = auditPackPermittedReportKeys();
    const reports = Array.from(new Set(selectedReports.filter((key) => permitted.has(key))));
    const extras = Array.from(new Set(selectedExtras.filter((key) => AUDIT_PACK_EXTRA_KEYS.has(key))));
    return { reports, extras };
  }

  function readAuditPackSettings() {
    try {
      return normalizeAuditPackSettings(JSON.parse(storageGet(auditPackStorageKey()) || 'null') || {});
    } catch (error) {
      return defaultAuditPackSettings();
    }
  }

  function saveAuditPackSettings(settings = state.auditPackSettings || defaultAuditPackSettings()) {
    const normalized = normalizeAuditPackSettings(settings);
    state.auditPackSettings = normalized;
    storageSet(auditPackStorageKey(), JSON.stringify(normalized));
    return normalized;
  }

  function auditPackDealerCode() {
    const form = $('#reportFilters');
    const formData = form ? formObject(form) : {};
    const dealerCode = cleanDealerCode(
      formData.dealerCode ||
      (state.activeAudit && state.activeAudit.dealerCode) ||
      activeDealerId() ||
      ''
    );
    return dealerCode === 'ALL' ? '' : dealerCode;
  }

  function auditPackSelectedReportKeys() {
    return $$('#completeAuditPackReports input[type="checkbox"]:checked')
      .map((box) => String(box.value || '').trim())
      .filter((key) => AUDIT_PACK_REPORT_KEYS.has(key));
  }

  function auditPackSelectedExtraKeys() {
    return $$('#completeAuditPackExtras input[type="checkbox"]:checked')
      .map((box) => String(box.value || '').trim())
      .filter((key) => AUDIT_PACK_EXTRA_KEYS.has(key));
  }

  function auditPackSelectedCount() {
    return Array.isArray(state.auditPackSettings?.reports)
      ? state.auditPackSettings.reports.length
      : auditPackSelectedReportKeys().length;
  }

  function auditPackSelectedCountText(count = auditPackSelectedCount()) {
    const total = Math.max(0, Number(count || 0));
    return `${wholeNumber(total)} Report${total === 1 ? '' : 's'} Selected`;
  }

  function updateAuditPackSelectedCount(count = auditPackSelectedCount()) {
    const node = $('#completeAuditPackSelectedCount');
    if (node) node.textContent = auditPackSelectedCountText(count);
  }

  function auditPackMatchesSearch(item = {}, searchTerm = '') {
    const term = String(searchTerm || '').trim().toLowerCase();
    if (!term) return true;
    const haystack = [
      item.key,
      item.label,
      item.group
    ].map((value) => String(value || '').toLowerCase());
    return haystack.some((value) => value.includes(term));
  }

  function auditPackGroupedReports(searchTerm = '') {
    const permitted = auditPackPermittedReportKeys();
    const lookup = new Map(AUDIT_PACK_REPORTS.filter((item) => permitted.has(item.key)).map((item) => [item.key, item]));
    return AUDIT_PACK_REPORT_GROUPS.map((group) => {
      const items = group.keys
        .map((key) => lookup.get(key))
        .filter(Boolean)
        .map((item) => {
          const withGroup = { ...item, group: group.title };
          return {
            ...withGroup,
            matchesSearch: auditPackMatchesSearch(withGroup, searchTerm)
          };
        });
      return {
        title: group.title,
        items,
        hasVisibleItems: items.some((item) => item.matchesSearch)
      };
    }).filter((group) => group.items.length);
  }

  function syncAuditPackSettingsFromDom() {
    const settings = normalizeAuditPackSettings({
      reports: auditPackSelectedReportKeys(),
      extras: auditPackSelectedExtraKeys()
    });
    state.auditPackSettings = settings;
    saveAuditPackSettings(settings);
    updateAuditPackSelectedCount(settings.reports.length);
    updateAuditPackGenerateButton();
    return settings;
  }

  function updateAuditPackGenerateButton() {
    const button = $('#completeAuditPackGenerate');
    if (!button) return;
    const settings = state.auditPackSettings || defaultAuditPackSettings();
    const dealerCode = auditPackDealerCode();
    button.disabled = state.auditPackInProgress || !dealerCode || !settings.reports.length;
    button.title = state.auditPackInProgress
      ? 'Generating audit pack...'
      : (!dealerCode ? 'Select a dealer code first' : !settings.reports.length ? 'Select at least one permitted report' : 'Generate the audit pack workbook');
  }

  function renderAuditPackModal(searchTerm = null) {
    const settings = saveAuditPackSettings(state.auditPackSettings || readAuditPackSettings());
    const reportSet = new Set(settings.reports);
    const extraSet = new Set(settings.extras);
    const searchInput = $('#completeAuditPackSearch');
    const term = searchTerm === null ? String(searchInput?.value || '').trim() : String(searchTerm || '').trim();
    if (searchInput && searchTerm !== null) searchInput.value = term;

    const reportGrid = $('#completeAuditPackReports');
    const extraGrid = $('#completeAuditPackExtras');
    const groups = auditPackGroupedReports(term);
    const hasVisibleReports = groups.some((group) => group.hasVisibleItems);
    if (reportGrid) {
      reportGrid.innerHTML = groups.length ? groups.map((group) => `
        <section class="audit-pack-report-group${group.hasVisibleItems ? '' : ' hidden'}">
          <h4 class="audit-pack-report-group-title">${escapeHtml(group.title)}</h4>
          <div class="audit-pack-group-items">
            ${group.items.map((item) => `
              <label class="audit-pack-option${item.matchesSearch ? '' : ' hidden'}">
                <input type="checkbox" value="${escapeHtml(item.key)}" ${reportSet.has(item.key) ? 'checked' : ''}>
                <span>${escapeHtml(item.label)}</span>
              </label>
            `).join('')}
          </div>
        </section>
      `).join('') : '';
      if (!hasVisibleReports) {
        reportGrid.innerHTML += '<p class="audit-pack-empty-state">No reports match your search.</p>';
      }
    }
    if (extraGrid) {
      extraGrid.innerHTML = normalizeUiRole(state.user?.role) !== 'super_admin' ? '' : AUDIT_PACK_EXTRA_OPTIONS.map((item) => `
        <label class="audit-pack-option audit-pack-option-soft">
          <input type="checkbox" value="${escapeHtml(item.key)}" ${extraSet.has(item.key) ? 'checked' : ''}>
          <span>${escapeHtml(item.label)}</span>
        </label>
      `).join('');
    }
    const isSuperAdmin = normalizeUiRole(state.user?.role) === 'super_admin';
    const optionalSection = $('#completeAuditPackOptionalSection');
    if (optionalSection) optionalSection.classList.toggle('hidden', !isSuperAdmin);
    const help = $('#completeAuditPackHelp');
    if (help) help.textContent = isSuperAdmin
      ? 'Choose report sheets to bundle into one Excel workbook. Audit Summary is included.'
      : 'Only reports permitted for viewing and Excel export are listed. The workbook contains only the reports you select.';
    updateAuditPackSelectedCount(settings.reports.length);
    updateAuditPackGenerateButton();
  }

  function openAuditPackModal() {
    if (state.auditPackInProgress) return;
    const dealerCode = auditPackDealerCode();
    if (!dealerCode) {
      toast('Select dealer code first', 'error');
      return;
    }
    renderAuditPackModal('');
    $('#completeAuditPackModal')?.classList.remove('hidden');
    $('#completeAuditPackGenerate')?.focus();
  }

  function closeAuditPackModal() {
    $('#completeAuditPackModal')?.classList.add('hidden');
  }

  function clearAuditPackTimers() {
    clearInterval(state.auditPackTimer);
    clearTimeout(state.auditPackCloseTimer);
    state.auditPackTimer = null;
    state.auditPackCloseTimer = null;
  }

  function setAuditPackProgressStepState(activeStep = 0, status = 'loading') {
    const steps = $$('#completeAuditPackProgressSteps li');
    steps.forEach((step, index) => {
      step.classList.remove('active', 'complete', 'error');
      if (status === 'error') {
        if (index < activeStep) step.classList.add('complete');
        else if (index === activeStep) step.classList.add('error');
        return;
      }
      if (status === 'complete') {
        if (index <= activeStep) step.classList.add('complete');
        return;
      }
      if (index < activeStep) step.classList.add('complete');
      else if (index === activeStep) step.classList.add('active');
    });
  }

  function setAuditPackProgress(progress = {}) {
    const percent = Math.max(0, Math.min(100, Number(progress.percent ?? state.auditPackProgress.percent ?? 0)));
    const activeStep = Math.max(0, Math.min(3, Number.isFinite(Number(progress.activeStep)) ? Number(progress.activeStep) : Number(state.auditPackProgress.activeStep || 0)));
    const status = String(progress.status || state.auditPackProgress.status || 'loading').trim() || 'loading';
    const message = String(progress.message ?? state.auditPackProgress.message ?? '').trim() || 'Preparing workbook...';
    state.auditPackProgress = {
      ...state.auditPackProgress,
      ...progress,
      percent,
      activeStep,
      status,
      message
    };
    const fill = $('#completeAuditPackProgressFill');
    if (fill) fill.style.width = `${percent}%`;
    const bar = $('#completeAuditPackProgressModal .audit-pack-progress-bar');
    if (bar) bar.setAttribute('aria-valuenow', String(Math.round(percent)));
    setText('completeAuditPackProgressText', message);
    const action = $('#completeAuditPackProgressAction');
    if (action) action.textContent = status === 'loading' ? 'Cancel' : 'Close';
    setAuditPackProgressStepState(activeStep, status);
  }

  function openAuditPackProgress() {
    clearAuditPackTimers();
    $('#completeAuditPackProgressModal')?.classList.remove('hidden');
    setAuditPackProgress({
      stage: 'preparing',
      percent: 6,
      message: 'Preparing workbook...',
      activeStep: 0,
      status: 'loading'
    });
  }

  function closeAuditPackProgress() {
    clearAuditPackTimers();
    $('#completeAuditPackProgressModal')?.classList.add('hidden');
    state.auditPackInProgress = false;
    state.auditPackAbortController = null;
    state.auditPackProgress = {
      stage: 'idle',
      percent: 0,
      message: '',
      activeStep: 0,
      status: 'idle'
    };
    updateReportButtons();
  }

  function cancelAuditPackGeneration() {
    if (!state.auditPackInProgress) {
      closeAuditPackProgress();
      return;
    }
    state.auditPackRequestId += 1;
    try {
      state.auditPackAbortController?.abort();
    } catch (error) {}
    clearAuditPackTimers();
    state.auditPackInProgress = false;
    state.auditPackAbortController = null;
    setAuditPackProgress({
      stage: 'cancelled',
      percent: Math.max(0, Number(state.auditPackProgress.percent || 0)),
      message: 'Audit pack generation cancelled',
      activeStep: Number(state.auditPackProgress.activeStep || 0),
      status: 'error'
    });
    updateReportButtons();
    state.auditPackCloseTimer = setTimeout(() => {
      closeAuditPackProgress();
    }, 300);
  }

  function collectAuditPackPayload() {
    const form = $('#reportFilters');
    const payload = form ? formObject(form) : {};
    const settings = syncAuditPackSettingsFromDom();
    delete payload.reportType;
    payload.dealerCode = auditPackDealerCode();
    // Keep the audit empty unless the user selected one. The server resolves
    // it to the dealer's active audit, matching standalone report exports.
    payload.auditId = String(payload.auditId || '').trim();
    payload.fromDate = String(payload.fromDate || '').trim();
    payload.toDate = String(payload.toDate || '').trim();
    payload.includeSummary = normalizeUiRole(state.user?.role) === 'super_admin';
    payload.reports = settings.reports;
    AUDIT_PACK_EXTRA_OPTIONS.forEach((item) => {
      payload[item.key] = normalizeUiRole(state.user?.role) === 'super_admin' && settings.extras.includes(item.key);
    });
    return payload;
  }

  function auditPackStageForElapsed(elapsedMs) {
    const stages = [
      { at: 0, percent: 8, activeStep: 0, message: 'Preparing workbook...' },
      { at: 650, percent: 22, activeStep: 0, message: 'Validating selection and filters...' },
      { at: 1600, percent: 44, activeStep: 1, message: 'Fetching report data...' },
      { at: 2900, percent: 70, activeStep: 2, message: 'Building workbook sheets...' },
      { at: 8000, percent: 84, activeStep: 2, message: 'Building workbook sheets...' },
      { at: 20_000, percent: 88, activeStep: 3, message: 'Finalizing download...' },
      { at: 45_000, percent: 91, activeStep: 3, message: 'Still generating the workbook. Larger audits can take a little longer...' },
      { at: 90_000, percent: 93, activeStep: 3, message: 'The workbook is taking longer than usual. Please keep this window open...' }
    ];
    let stage = stages[0];
    stages.forEach((candidate) => {
      if (elapsedMs >= candidate.at) stage = candidate;
    });
    const percent = Math.min(94, Math.max(stage.percent, stage.percent + Math.floor((elapsedMs - stage.at) / 350)));
    return { ...stage, percent };
  }

  async function generateAuditPack() {
    if (state.auditPackInProgress) return;
    const payload = collectAuditPackPayload();
    if (!payload.dealerCode) {
      toast('Select dealer code first', 'error');
      return;
    }

    closeAuditPackModal();
    openAuditPackProgress();

    const requestId = ++state.auditPackRequestId;
    state.auditPackInProgress = true;
    state.auditPackAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    updateReportButtons();
    const startedAt = Date.now();
    state.auditPackTimer = setInterval(() => {
      if (requestId !== state.auditPackRequestId || !state.auditPackInProgress) return;
      const stage = auditPackStageForElapsed(Date.now() - startedAt);
      setAuditPackProgress({
        stage: 'loading',
        percent: stage.percent,
        message: stage.message,
        activeStep: stage.activeStep,
        status: 'loading'
      });
    }, 250);

    try {
      const downloadOptions = {
        timeoutMs: 120000,
        ...(state.auditPackAbortController ? { signal: state.auditPackAbortController.signal } : {})
      };
      const fileName = await downloadPost('/api/reports/download-complete-audit-pack', payload, undefined, downloadOptions);
      if (requestId !== state.auditPackRequestId) return;
      clearAuditPackTimers();
      state.auditPackInProgress = false;
      state.auditPackAbortController = null;
      setAuditPackProgress({
        stage: 'complete',
        percent: 100,
        message: fileName ? `Download started: ${fileName}` : 'Download started',
        activeStep: 3,
        status: 'complete'
      });
      updateReportButtons();
      toast('Audit pack download started', 'success');
      state.auditPackCloseTimer = setTimeout(() => {
        if (requestId !== state.auditPackRequestId) return;
        closeAuditPackProgress();
      }, 900);
    } catch (error) {
      if (requestId !== state.auditPackRequestId) return;
      clearAuditPackTimers();
      state.auditPackInProgress = false;
      state.auditPackAbortController = null;
      updateReportButtons();
      if (error && error.name === 'AbortError') {
        setAuditPackProgress({
          stage: 'cancelled',
          percent: Math.max(0, Number(state.auditPackProgress.percent || 0)),
          message: 'Audit pack generation cancelled',
          activeStep: Number(state.auditPackProgress.activeStep || 0),
          status: 'error'
        });
        state.auditPackCloseTimer = setTimeout(() => {
          if (requestId !== state.auditPackRequestId) return;
          closeAuditPackProgress();
        }, 250);
        return;
      }
      const message = error.message || 'Audit Pack generation failed. Please try again.';
      setAuditPackProgress({
        stage: 'error',
        percent: Math.max(0, Number(state.auditPackProgress.percent || 0)),
        message,
        activeStep: Number(state.auditPackProgress.activeStep || 0),
        status: 'error'
      });
      toast(message, 'error');
    }
  }

  function hasReportCriteria() {
    const params = reportParams();
    return Boolean(params.reportType);
  }

  function saveReportState(hasRun = state.reportHasRun) {
    const form = $('#reportFilters');
    if (!form) return;
    const params = reportParams();
    localStorage.setItem(REPORT_STATE_KEY, JSON.stringify({
      reportType: params.reportType || activeReportType(),
      filters: formObject(form),
      hasRun: Boolean(hasRun),
      scanModeDefaultVersion: REPORT_SCAN_MODE_DEFAULT_VERSION,
      savedAt: Date.now()
    }));
  }

  function restoreReportState() {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(REPORT_STATE_KEY) || 'null');
    } catch (error) {
      saved = null;
    }
    if (!saved || !REPORT_TITLES[saved.reportType]) return false;
    setReportTab(saved.reportType, { persist: false });
    const form = $('#reportFilters');
    Object.entries(saved.filters || {}).forEach(([name, value]) => {
      const field = $(`[name="${CSS.escape(name)}"]`, form);
      if (!field) return;
      if (field.type === 'checkbox') field.checked = value === 'on' || value === true;
      else field.value = value;
    });
    if ((saved.scanModeDefaultVersion || 0) < REPORT_SCAN_MODE_DEFAULT_VERSION) {
      const scannedOnly = $('[name="showScannedPartsOnly"]', form);
      const fullMaster = $('[name="showFullMasterWithZeroScan"]', form);
      if (scannedOnly) scannedOnly.checked = false;
      if (fullMaster) fullMaster.checked = false;
    }
    applyReportScanModeDefaults();
    return Boolean(saved.hasRun);
  }

  function applyReportScanModeDefaults() {
    const form = $('#reportFilters');
    const scannedOnly = $('[name="showScannedPartsOnly"]', form);
    const fullMaster = $('[name="showFullMasterWithZeroScan"]', form);
    if (!scannedOnly || !fullMaster) return;
    if (scannedOnly.checked) fullMaster.checked = false;
    if (fullMaster.checked) scannedOnly.checked = false;
  }

  function resetReportPreview(message = 'Select filters to load report automatically.') {
    state.reportLoaded = false;
    state.reportHasRun = false;
    state.reportTableRows = [];
    state.reportTableColumns = [];
    state.reportTableTotalRows = 0;
    state.reportTableGrandTotal = null;
    state.reportTableSummary = null;
    state.reportTableSections = null;
    renderMovementWiseStockSummary({}, '');
    $('#reportHead').innerHTML = '';
    $('#reportRows').innerHTML = '';
    if ($('#reportTableSearch')) $('#reportTableSearch').value = '';
    setText('reportCount', '0 rows');
    setText('reportPartCount', 'Total Parts: 0');
    const box = $('#reportMessage');
    if (box) {
      box.className = 'form-message';
      box.textContent = message;
    }
    if (isProductGroupSummaryReport()) {
      clearProductGroupSummaryState();
    }
    updateReportButtons();
  }

  function columnsForRows(rows) {
    const preferred = ['partNumber', 'partNo', 'partNum', 'partDescription', 'productCategory', 'category', 'mrp', 'dlc', 'productGroup', 'partSubGroup', 'model', 'manufacturingYear', 'year', 'binLocation', 'bin', 'systemQty', 'systemQuantity', 'physicalQty', 'physicalQuantity', 'totalPhysicalQty', 'differenceQty', 'varianceQuantity', 'status'];
    const keys = Object.keys(rows[0] || {}).filter((key) => !key.startsWith('_'));
    const sorted = preferred.filter((key) => keys.includes(key)).concat(keys.filter((key) => !preferred.includes(key)));
    return sorted.slice(0, 14).map((key) => ({ key, header: key.replace(/([A-Z])/g, ' $1').replace(/^./, (char) => char.toUpperCase()) }));
  }

  function reportColumnKey(column, index) {
    return column.key || `col${index}`;
  }

  function reportLayoutStorageKey(reportType = activeReportType()) {
    return REPORT_LAYOUT_KEYS[reportType] || `${String(reportType || 'default').replace(/[^a-z0-9]+/gi, '_').toLowerCase()}_report_layout`;
  }

  function defaultReportLayout() {
    return { layout: 'full', width: '100%', height: 'auto', columnWidths: {}, columnOrder: [] };
  }

  function normalizeReportLayoutPrefs(prefs = {}) {
    const normalized = { ...defaultReportLayout(), ...(prefs || {}) };
    const height = String(normalized.height || '').trim();
    const isCustomHeight = /^\d+(\.\d+)?px$/i.test(height);
    const isLegacyDefault = !height || height === 'calc(100vh - 360px)';
    if (isLegacyDefault || (!isCustomHeight && height !== 'auto')) {
      normalized.height = normalized.layout === 'compact' ? '440px' : 'auto';
    } else if (normalized.layout === 'compact' && !isCustomHeight) {
      normalized.height = '440px';
    }
    return normalized;
  }

  function reportColumnPrefs() {
    return readReportLayoutPrefs().columnWidths || {};
  }

  function saveReportColumnWidth(reportType, key, width) {
    const prefs = readReportLayoutPrefs();
    const columnWidths = { ...(prefs.columnWidths || {}) };
    columnWidths[key] = Math.max(70, Math.round(width));
    saveReportLayoutPrefs({ columnWidths });
  }

  function reportTableTotalWidth(table = $('#reportTable')) {
    if (!table) return 0;
    return $$('col', table).reduce((sum, item) => sum + (Number.parseFloat(item.style.width) || 120), 0);
  }

  function applyReportTableWidth(table = $('#reportTable')) {
    if (!table) return 0;
    const total = reportTableTotalWidth(table);
    if (total) {
      table.style.minWidth = `${Math.round(total)}px`;
      table.style.setProperty('--report-table-width', `${Math.round(total)}px`);
    }
    return total;
  }

  function setReportColumnWidth(index, width) {
    const table = $('#reportTable');
    const th = $(`#reportHead th[data-col-index="${index}"]`);
    const col = $(`col[data-col-index="${index}"]`, table);
    const nextWidth = Math.max(70, Math.round(width));
    if (th) th.style.width = `${nextWidth}px`;
    if (col) {
      col.style.width = `${nextWidth}px`;
      col.style.minWidth = '70px';
    }
    applyReportTableWidth(table);
    return nextWidth;
  }

  function measureReportColumnAutoWidth(index) {
    const th = $(`#reportHead th[data-col-index="${index}"]`);
    if (!th) return 120;
    const measurer = document.createElement('span');
    const headerStyle = window.getComputedStyle(th);
    measurer.style.position = 'fixed';
    measurer.style.left = '-9999px';
    measurer.style.top = '-9999px';
    measurer.style.visibility = 'hidden';
    measurer.style.whiteSpace = 'nowrap';
    measurer.style.font = headerStyle.font;
    document.body.appendChild(measurer);
    const measure = (text, font) => {
      measurer.style.font = font;
      measurer.textContent = String(text || '').trim();
      return Math.ceil(measurer.getBoundingClientRect().width);
    };
    let width = measure(th.querySelector('.report-th-content')?.textContent || th.textContent || '', headerStyle.font);
    $$('#reportRows tr').forEach((row) => {
      const cell = row.children[index];
      if (!cell || cell.colSpan > 1) return;
      const style = window.getComputedStyle(cell);
      width = Math.max(width, measure(cell.textContent || '', style.font));
    });
    measurer.remove();
    const padding = 34;
    const key = th.dataset.colKey || '';
    const maxWidth = isDescriptionReportColumn(key) || /raw/i.test(key) ? 560 : 420;
    return Math.max(70, Math.min(maxWidth, width + padding));
  }

  function autoFitReportColumn(index, key, reportType = activeReportType()) {
    if (!Number.isFinite(index)) return;
    const width = setReportColumnWidth(index, measureReportColumnAutoWidth(index));
    if (key) saveReportColumnWidth(reportType, key, width);
    refreshReportTableLayout();
  }

  function reportColumnOrder() {
    const order = readReportLayoutPrefs().columnOrder;
    return Array.isArray(order) ? order : [];
  }

  function applyReportColumnOrder(columns, reportType = activeReportType()) {
    const order = reportColumnOrder(reportType);
    if (!order.length) return columns;
    const byKey = new Map(columns.map((column, index) => [reportColumnKey(column, index), column]));
    return order.map((key) => byKey.get(key)).filter(Boolean).concat(columns.filter((column, index) => !order.includes(reportColumnKey(column, index))));
  }

  function saveReportColumnOrder(keys) {
    saveReportLayoutPrefs({ columnOrder: keys });
  }

  function isDescriptionReportColumn(key) {
    return /description|category|productGroup|partSubGroup|subGroup|name|reason|rawScannedValue|rawScan/i.test(key || '');
  }

  function isPartNumberColumn(key) {
    return /part(Number|No|Num)$|^part$|extractedPartNumber/i.test(key || '');
  }

  function isDeviceColumn(key) {
    return /device(Id|Name)?$|scanner/i.test(key || '');
  }

  function reportCellHref(column, row, displayValue) {
    const key = column.key || '';
    const rawValue = row[key];
    const value = String(rawValue ?? displayValue ?? '').trim();
    if (!value || value === '-') return '';
    if (isPartNumberColumn(key)) return dashboardHref({ view: 'master', partNumber: value });
    if (/deviceId$/i.test(key)) return dashboardHref({ view: 'devices', deviceId: value });
    if (/deviceName$|scanner/i.test(key)) return dashboardHref({ view: 'devices', deviceId: row.deviceId || value });
    if (/audit(Id|Name)?$/i.test(key)) return dashboardHref({ view: 'reports', auditId: value });
    if (/report/i.test(key)) return dashboardHref({ view: 'reports', reportType: value });
    return '';
  }

  function reportCellContent(column, row, displayValue) {
    if (activeReportType() === 'partwise-inventory-audit') {
      if (column.key === 'transactionHistory') return `<button class="btn light" type="button" data-part-transaction-history="${escapeHtml(row.partNumber)}">View History</button>`;
      if (column.key === 'auditCountAction') return `<button class="btn light" type="button" data-record-audit-count="${escapeHtml(row.partNumber)}">Record Count</button>`;
      if (column.key === 'auditCountedQty') return `<span>${row[column.key] == null ? 'Not counted' : escapeHtml(displayValue)}</span> <button class="btn light" type="button" data-record-audit-count="${escapeHtml(row.partNumber)}">Record Count</button>`;
      if (['outwardAfterCountQty', 'fittedAfterCountQty', 'auditCountDlc', 'auditCountedValueDlc'].includes(column.key) && row[column.key] == null) return '<span class="muted">Not counted</span>';
    }
    if (activeReportType() === 'new-part-identification' && column.key === 'history') return `<button class="btn light" type="button" data-new-part-history="${escapeHtml(row.partNumber)}">View History</button>`;
    if (activeReportType() === 'new-part-identification' && column.key === 'verificationAction') {
      const permitted = normalizeUiRole(state.user?.role) === 'super_admin' || state.effectiveAccess['report:new-part-identification']?.approve === true;
      return permitted && row.reconciliationStatus === 'Not Found' ? `<button class="btn light" type="button" data-new-part-verify="${escapeHtml(row.partNumber)}" data-decision="CONFIRMED">Confirm</button> <button class="btn light" type="button" data-new-part-verify="${escapeHtml(row.partNumber)}" data-decision="REJECTED">Reject</button>` : '';
    }
    const href = reportCellHref(column, row, displayValue);
    const className = `table-link ${isPartNumberColumn(column.key || '') ? 'part-link' : ''}`.trim();
    return href ? enterpriseLink(displayValue, href, { className, label: `Open ${column.header || column.key || 'record'} ${displayValue} in a new tab` }) : escapeHtml(displayValue);
  }

  function reportColumnWidth(column, index, reportType = activeReportType()) {
    const key = reportColumnKey(column, index);
    const saved = Number(reportColumnPrefs()[key] || 0);
    if (saved >= 70) return saved;
    if (reportType === 'category-wise-variance-summary') {
      const categoryVarianceWidths = {
        productCategory: 230,
        action: 180,
        totalScannedParts: 150,
        totalScannedQuantity: 175,
        sumPhysicalValueOnMRP: 220,
        sumPhysicalValueOnDLC: 220,
        sumVarianceOnMRP: 190,
        sumVarianceOnDLC: 190
      };
      if (categoryVarianceWidths[key]) return categoryVarianceWidths[key];
    }
    if (/^select$/i.test(key)) return 44;
    if (/raw.*scan|rawScannedValue/i.test(key)) return 320;
    if (/scanDetails/i.test(key)) return 360;
    if (/scanCount/i.test(key)) return 90;
    if (/device/i.test(key)) return 220;
    if (/dealerName/i.test(key)) return 190;
    if (/dealerCode/i.test(key)) return 100;
    if (/^(qty|quantity|availableQty|physicalQty|systemQty|differenceQty|varianceQuantity)$/i.test(key)) return 70;
    if (/^(mrp|dlc)$/i.test(key)) return 100;
    if (/scanType|^type$/i.test(key)) return 110;
    if (/binLocation|^bin$/i.test(key)) return 110;
    if (/syncStatus|status/i.test(key)) return 110;
    if (isDateReportColumn(key)) return 210;
    if (isNumericReportColumn(key)) return 100;
    if (isDescriptionReportColumn(key)) return /description/i.test(key) ? 240 : 180;
    if (isPartNumberColumn(key)) return 150;
    return 145;
  }

  function reportColumnClass(column, index) {
    const key = reportColumnKey(column, index);
    return [
      isNumericReportColumn(key) ? 'numeric-header' : '',
      isCurrentPhysicalReportColumn(column) ? 'current-physical-header' : '',
      isDescriptionReportColumn(key) ? 'description-header' : '',
      isPartNumberColumn(key) ? 'part-header' : ''
    ].filter(Boolean).join(' ');
  }

  function activeReportSort(reportType = activeReportType()) {
    return state.reportSort.reportType === reportType ? state.reportSort : { reportType, key: '', direction: 'asc' };
  }

  function reportSortValue(row, column) {
    const key = column.key || '';
    const value = row ? row[key] : '';
    if (value === null || value === undefined || value === '') return { empty: true, value: '' };
    if (typeof value === 'number') return { empty: false, type: 'number', value };
    const text = String(value).trim();
    if (!text) return { empty: true, value: '' };
    const number = Number(text.replace(/,/g, ''));
    if ((isNumericReportColumn(key) || /^-?\d[\d,]*(\.\d+)?$/.test(text)) && !Number.isNaN(number)) {
      return { empty: false, type: 'number', value: number };
    }
    if (isDateReportColumn(key)) {
      const time = Date.parse(text);
      if (!Number.isNaN(time)) return { empty: false, type: 'number', value: time };
    }
    return { empty: false, type: 'text', value: text.toLowerCase(), text };
  }

  function sortReportRows(rows, columns, reportType = activeReportType()) {
    const sort = activeReportSort(reportType);
    if (!sort.key) return rows || [];
    const column = (columns || []).find((item, index) => reportColumnKey(item, index) === sort.key);
    if (!column) return rows || [];
    const direction = sort.direction === 'desc' ? -1 : 1;
    return (rows || []).map((row, index) => ({ row, index })).sort((a, b) => {
      const left = reportSortValue(a.row, column);
      const right = reportSortValue(b.row, column);
      if (left.empty && right.empty) return a.index - b.index;
      if (left.empty) return 1;
      if (right.empty) return -1;
      let result = 0;
      if (left.type === 'number' && right.type === 'number') {
        result = left.value - right.value;
      } else {
        result = String(left.text || left.value).localeCompare(String(right.text || right.value), undefined, { numeric: true, sensitivity: 'base' });
      }
      return result === 0 ? a.index - b.index : result * direction;
    }).map((item) => item.row);
  }

  function reportRowsForDisplay(rows, columns, reportType = activeReportType()) {
    return sortReportRows(reportVisibleRows(rows), columns, reportType);
  }

  function updateReportPartCount(rows = [], totalRows = 0) {
    const requestedTotal = Number(totalRows);
    const count = Number.isFinite(requestedTotal) && requestedTotal >= 0 ? requestedTotal : (rows || []).length;
    setText('reportPartCount', `Total Parts: ${wholeNumber(count)}`);
  }

  function reportCellClass(column, value) {
    const key = column.key || '';
    const isNumber = typeof value === 'number' || (isNumericReportColumn(key) && value !== '' && value !== null && !Number.isNaN(Number(value)));
    return [
      isNumber ? 'numeric-cell number-cell' : '',
      isCurrentPhysicalReportColumn(column) ? 'current-physical-cell' : '',
      ['actualInwardScannedQty', 'actualInwardScannedDlcValue'].includes(key) ? 'historical-inward-cell' : '',
      isDescriptionReportColumn(key) ? 'description-cell' : '',
      isPartNumberColumn(key) ? 'part-cell' : '',
      key.toLowerCase().includes('raw') ? 'raw-cell' : ''
    ].filter(Boolean).join(' ');
  }

  function isCurrentPhysicalReportColumn(column = {}) {
    const key = String(column.key || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
    const header = String(column.header || '').replace(/\s+/g, ' ').trim().toLowerCase();
    return ['currentphysicalqty', 'currentphysicalquantity', 'currentphysicalstockvaluedlc'].includes(key)
      || /^current physical (qty|quantity|value \(dlc\))$/i.test(header);
  }

  function isDateReportColumn(key) {
    return /date|time|timestamp|createdAt|updatedAt/i.test(key || '');
  }

  function formatReportCellValue(column, value) {
    const key = column.key || '';
    if (isDateReportColumn(key) && value) return dateTime(value) || value;
    const isNumber = typeof value === 'number' || (isNumericReportColumn(key) && value !== '' && value !== null && !Number.isNaN(Number(value)));
    return isNumber ? money2(value) : value;
  }

  function renderReportHeader(keys, reportType = activeReportType()) {
    const widths = keys.map((column, index) => reportColumnWidth(column, index, reportType));
    const table = $('#reportTable');
    const wrap = $('#reportTableWrap');
    const sort = activeReportSort(reportType);
    if (table) table.dataset.reportType = reportType || '';
    if (wrap) wrap.dataset.reportType = reportType || '';
    let colgroup = $('colgroup', table);
    if (!colgroup) {
      colgroup = document.createElement('colgroup');
      table.insertBefore(colgroup, table.firstChild);
    }
    colgroup.innerHTML = widths.map((width, index) => {
      const key = reportColumnKey(keys[index], index);
      return `<col data-col-index="${index}" data-col-key="${escapeHtml(key)}" style="width:${width}px;min-width:70px">`;
    }).join('');
    applyReportTableWidth(table);
    $('#reportHead').innerHTML = `<tr>${keys.map((column, index) => {
      const key = reportColumnKey(column, index);
      const width = widths[index];
      const isSorted = sort.key === key;
      const direction = isSorted ? (sort.direction === 'desc' ? 'descending' : 'ascending') : 'none';
      const sortLabel = isSorted ? (sort.direction === 'desc' ? 'Sorted high to low' : 'Sorted low to high') : 'Not sorted';
      const sortStateClass = isSorted ? `is-${sort.direction}` : 'is-none';
      const historicalInward = ['actualInwardScannedQty', 'actualInwardScannedDlcValue'].includes(key) ? 'historical-inward-header' : '';
      return `<th class="${reportColumnClass(column, index)} ${historicalInward} ${isSorted ? `sorted-${escapeHtml(sort.direction)}` : ''}" draggable="true" data-col-index="${index}" data-col-key="${escapeHtml(key)}" aria-sort="${escapeHtml(direction)}" style="width:${width}px;text-align:left"><button type="button" class="report-sort-button" title="Sort ${escapeHtml(column.header)}" aria-label="Sort ${escapeHtml(column.header)}" style="justify-content:flex-start;text-align:left"><span class="report-th-content" style="text-align:left">${escapeHtml(column.header)}</span><span class="report-sort-indicator ${escapeHtml(sortStateClass)}" aria-hidden="true"><span class="report-sort-caret report-sort-up"></span><span class="report-sort-caret report-sort-down"></span></span><span class="sr-only">${escapeHtml(sortLabel)}</span></button><span class="report-col-resize" role="separator" aria-label="Resize column. Double click to auto fit."></span></th>`;
    }).join('')}</tr>`;
  }

  function refreshReportTableLayout() {
    const wrap = $('#reportTableWrap');
    const table = $('#reportTable');
    if (!wrap || !table) return;
    table.style.tableLayout = 'fixed';
    applyReportTableWidth(table);
    requestAnimationFrame(() => {
      const maxLeft = Math.max(0, wrap.scrollWidth - wrap.clientWidth);
      wrap.scrollLeft = Math.min(maxLeft, Math.max(0, wrap.scrollLeft));
    });
  }

  function reportVisibleRows(rows) {
    const search = ($('#reportTableSearch')?.value || '').trim().toLowerCase();
    if (!search) return rows || [];
    return (rows || []).filter((row) => Object.values(row).some((value) => String(value ?? '').toLowerCase().includes(search)));
  }

  function renderReportTable(columns, rows, totalRows, grandTotal, reportType = activeReportType()) {
    state.reportTableRows = rows || [];
    state.reportTableColumns = columns || [];
    state.reportTableTotalRows = totalRows || rows.length;
    state.reportTableGrandTotal = grandTotal || null;
    updateReportPartCount(rows || [], state.reportTableTotalRows);
    if (reportType === 'category-wise-variance-summary') {
      renderCategoryWiseVarianceTable(rows, totalRows, grandTotal, reportType);
      return;
    }
    if (reportType === 'stock-summary') {
      renderStockSummaryTable(columns, rows, totalRows, reportType);
      return;
    }
    if (reportType === 'partwise-inventory-audit') {
      renderPartwiseInventoryAuditTable(columns, rows, totalRows, reportType);
      return;
    }
    const keys = reportColumnsForDisplay(columns, rows, reportType, reportType === 'new-part-identification' ? 0 : 18);
    const visibleRows = reportRowsForDisplay(rows, keys, reportType);
    const pageRows = visibleRows.slice(0, 500);
    renderReportHeader(keys, reportType);
    $('#reportRows').innerHTML = pageRows.map((row) => `
      <tr>${keys.map((column) => {
        const value = formatReportCellValue(column, row[column.key]);
        const isNumber = reportCellClass(column, row[column.key]).includes('numeric-cell');
        return `<td class="${reportCellClass(column, row[column.key])}" data-type="${isNumber ? 'number' : 'text'}" title="${escapeHtml(value)}">${reportCellContent(column, row, value)}</td>`;
      }).join('')}</tr>
    `).join('');
    setText('reportCount', `${pageRows.length} shown${visibleRows.length !== pageRows.length ? ` of ${visibleRows.length}` : ''}${totalRows ? ` | ${totalRows} total` : ''}`);
    refreshReportTableLayout();
    enhanceCoreTables();
  }

  function isNumericReportColumn(key) {
    return /qty|quantity|mrp|dlc|value|variance|sale/i.test(key || '');
  }

  function statusBadge(status) {
    const sync = normalizedDisplaySyncStatus({ syncStatus: status });
    if (sync) return syncStatusBadge(sync);
    const normalized = String(status || '').toUpperCase();
    const cls = normalized.replace(/\s+/g, '-').toLowerCase();
    return `<span class="report-status-badge ${cls}">${escapeHtml(status || '')}</span>`;
  }

  function renderPartwiseInventoryAuditTable(columns, rows, totalRows, reportType = activeReportType()) {
    const keys = reportColumnsForDisplay(columns, rows, reportType, 0);
    const visibleRows = reportRowsForDisplay(rows, keys, reportType);
    const pageRows = visibleRows.slice(0, 500);
    renderReportHeader(keys, reportType);
    const historicalInwardTotals = visibleRows.reduce((totals, row) => {
      totals.actualInwardScannedQty += Number(row.actualInwardScannedQty || 0);
      totals.actualInwardScannedDlcValue += Number(row.actualInwardScannedDlcValue || 0);
      return totals;
    }, { actualInwardScannedQty: 0, actualInwardScannedDlcValue: 0 });
    const bodyRows = pageRows.map((row) => `
      <tr>${keys.map((column) => {
        const value = row[column.key];
        const isNumber = typeof value === 'number' || (isNumericReportColumn(column.key) && value !== '' && value !== null && !Number.isNaN(Number(value)));
        const text = isNumber ? money2(value) : (isDateReportColumn(column.key) && value ? dateTime(value) || value : value);
        const cell = column.key === 'status' ? statusBadge(value) : reportCellContent(column, row, text);
        return `<td class="${reportCellClass(column, value)}" data-type="${isNumber ? 'number' : 'text'}" title="${escapeHtml(text)}">${cell}</td>`;
      }).join('')}</tr>
    `).join('');
    const totalRow = `
      <tr class="historical-inward-total-row">
        ${keys.map((column, index) => {
          if (index === 0) return '<td class="historical-inward-total-label">TOTAL INWARD SCANNED</td>';
          if (column.key === 'actualInwardScannedQty') return `<td class="historical-inward-cell historical-inward-total-value" data-type="number">${escapeHtml(money2(historicalInwardTotals.actualInwardScannedQty))}</td>`;
          if (column.key === 'actualInwardScannedDlcValue') return `<td class="historical-inward-cell historical-inward-total-value" data-type="number">${escapeHtml(money2(historicalInwardTotals.actualInwardScannedDlcValue))}</td>`;
          return '<td></td>';
        }).join('')}
      </tr>`;
    $('#reportRows').innerHTML = `${bodyRows}${totalRow}`;
    setText('reportCount', `${pageRows.length} shown${visibleRows.length !== pageRows.length ? ` of ${visibleRows.length}` : ''}${totalRows ? ` | ${totalRows} total` : ''}`);
    refreshReportTableLayout();
    enhanceCoreTables();
  }

  function renderCategoryWiseVarianceTable(rows, totalRows, grandTotal, reportType = activeReportType()) {
    const keys = reportColumnsForDisplay(state.reportTableColumns && state.reportTableColumns.length ? state.reportTableColumns : [
      { header: 'Product Category', key: 'productCategory' },
      { header: 'Action / Scan Type', key: 'action' },
      { header: 'Total Scanned Parts', key: 'totalScannedParts' },
      { header: 'Total Scanned Quantity', key: 'totalScannedQuantity' },
      { header: 'Sum of Physical Value On MRP', key: 'sumPhysicalValueOnMRP' },
      { header: 'Sum of Physical Value On DLC', key: 'sumPhysicalValueOnDLC' },
      { header: 'Sum of Variance On MRP', key: 'sumVarianceOnMRP' },
      { header: 'Sum of Variance On DLC', key: 'sumVarianceOnDLC' }
    ], rows, reportType, 0);
    const filteredRows = reportRowsForDisplay(rows, keys, reportType);
    renderReportHeader(keys, reportType);
    let lastCategory = '';
    const pageRows = filteredRows.slice(0, 500);
    const bodyRows = pageRows.map((row) => {
      const isSubtotal = row.rowType === 'subtotal';
      const category = String(row.productCategory || '');
      const baseCategory = category.replace(/\s+TOTAL$/i, '');
      const showCategory = isSubtotal || baseCategory !== lastCategory;
      if (!isSubtotal) lastCategory = baseCategory;
      return `
        <tr class="${isSubtotal ? 'category-total-row' : ''}">
          ${keys.map((column) => {
            const value = column.key === 'productCategory' && !showCategory ? '' : row[column.key];
            const isNumber = isNumericReportColumn(column.key) || column.key === 'totalScannedParts';
            const text = isNumber ? money2(value) : (value || '');
            return `<td class="${column.key === 'productCategory' && showCategory ? 'category-first-cell' : ''} ${isNumber ? 'numeric-cell number-cell' : reportCellClass(column, value)}" data-type="${isNumber ? 'number' : 'text'}">${reportCellContent(column, row, text)}</td>`;
          }).join('')}
        </tr>
      `;
    }).join('');
    const totals = grandTotal || rows.reduce((total, row) => {
      if (row.rowType === 'subtotal') {
        total.totalScannedParts += Number(row.totalScannedParts || 0);
        total.totalScannedQuantity += Number(row.totalScannedQuantity || 0);
        total.sumPhysicalValueOnMRP += Number(row.sumPhysicalValueOnMRP || 0);
        total.sumPhysicalValueOnDLC += Number(row.sumPhysicalValueOnDLC || 0);
        total.sumVarianceOnMRP += Number(row.sumVarianceOnMRP || 0);
        total.sumVarianceOnDLC += Number(row.sumVarianceOnDLC || 0);
      }
      return total;
    }, { totalScannedParts: 0, totalScannedQuantity: 0, sumPhysicalValueOnMRP: 0, sumPhysicalValueOnDLC: 0, sumVarianceOnMRP: 0, sumVarianceOnDLC: 0 });
    $('#reportRows').innerHTML = `${bodyRows}
      <tr class="grand-total-row">
        ${keys.map((column) => {
          if (column.key === 'productCategory') return '<td>Grand Total</td>';
          if (column.key === 'action') return '<td></td>';
          const isNumber = isNumericReportColumn(column.key) || column.key === 'totalScannedParts';
          return `<td class="${isNumber ? 'numeric-cell number-cell' : ''}" data-type="${isNumber ? 'number' : 'text'}">${escapeHtml(isNumber ? money2(totals[column.key]) : (totals[column.key] || ''))}</td>`;
        }).join('')}
      </tr>
    `;
    setText('reportCount', `${pageRows.length} shown${filteredRows.length !== pageRows.length ? ` of ${filteredRows.length}` : ''}${totalRows ? ` | ${totalRows} total` : ''}`);
    refreshReportTableLayout();
    enhanceCoreTables();
  }

  function stockSummaryNumber(value) {
    if (value === undefined || value === null || value === '') return '';
    const num = Number(value);
    return Number.isFinite(num) ? String(Math.round(num)) : String(value);
  }

  function stockSummaryMoney(value, signed = false) {
    if (value === undefined || value === null || value === '') return '';
    const num = Number(value);
    if (!Number.isFinite(num)) return String(value);
    const amount = Math.round(Math.abs(num)).toLocaleString('en-IN');
    if (!signed) return `₹ ${amount}`;
    return num < 0 ? `₹ (${amount})` : `₹ ${amount}`;
  }

  function stockSummaryReconciliationRows(summary = {}, sections = {}) {
    const reconciliation = summary.reconciliationSummary || sections.reconciliationSummary || {};
    const rows = Array.isArray(reconciliation.rows) ? reconciliation.rows : [];
    if (rows.length) return rows;
    const dmsStockValue = Number(reconciliation.dmsStockValue ?? summary.dmsStockValueDLC ?? summary.dmsStockValue ?? 0);
    const actualPhysicalStockValue = Number(reconciliation.actualPhysicalStockValue ?? summary.actualStockValueDLC ?? summary.actualPhysicalStockValue ?? 0);
    const varianceValue = Number(reconciliation.varianceValue ?? actualPhysicalStockValue - dmsStockValue);
    const shortagesIdentified = Number(reconciliation.shortagesIdentified ?? summary.totalShortValue ?? 0);
    const excessStockIdentified = Number(reconciliation.excessStockIdentified ?? summary.totalExcessValue ?? 0);
    const damagedItemsConsidered = Number(reconciliation.damagedItemsConsidered ?? summary.damagedItemsValue ?? 0);
    const manualContributionAdjustment = Number(reconciliation.manualContributionAdjustment ?? summary.manualContribution ?? 0);
    const undefinedDeadLineItems = Number(reconciliation.undefinedDeadLineItems ?? summary.undefinedDeadLineItems ?? 0);
    const finalNetDifference = Number(reconciliation.finalNetDifference ?? summary.netDiff ?? varianceValue);
    const status = reconciliation.status || (finalNetDifference < 0 ? 'NET SHORTAGE' : finalNetDifference > 0 ? 'NET EXCESS' : 'BALANCED');
    const remarks = reconciliation.remarks || (finalNetDifference < 0
      ? `Physical inventory is lower than DMS inventory by ₹ ${Math.abs(Math.round(finalNetDifference)).toLocaleString('en-IN')} after adjusting excess stock.`
      : finalNetDifference > 0
        ? `Physical inventory is higher than DMS inventory by ₹ ${Math.abs(Math.round(finalNetDifference)).toLocaleString('en-IN')} after adjusting shortage stock.`
        : 'Physical inventory matches DMS inventory after adjustments.');
    return [
      { label: 'DMS Stock Value', value: dmsStockValue, displayValue: stockSummaryMoney(dmsStockValue), kind: 'currency' },
      { label: 'Actual Physical Stock Value', value: actualPhysicalStockValue, displayValue: stockSummaryMoney(actualPhysicalStockValue), kind: 'currency' },
      { label: 'Variance Value', value: varianceValue, displayValue: stockSummaryMoney(varianceValue, true), kind: 'variance' },
      { label: 'Shortages Identified', value: shortagesIdentified, displayValue: stockSummaryMoney(shortagesIdentified), kind: 'short' },
      { label: 'Excess Stock Identified', value: excessStockIdentified, displayValue: stockSummaryMoney(excessStockIdentified), kind: 'excess' },
      { label: 'Damaged Items Considered', value: damagedItemsConsidered, displayValue: stockSummaryMoney(damagedItemsConsidered), kind: 'damage' },
      { label: 'Manual Contribution / Adjustment', value: manualContributionAdjustment, displayValue: stockSummaryMoney(manualContributionAdjustment), kind: 'manual' },
      { label: 'Undefined / Dead Line Items', value: undefinedDeadLineItems, displayValue: stockSummaryMoney(undefinedDeadLineItems), kind: 'undefined' },
      { label: 'FINAL NET DIFFERENCE', value: finalNetDifference, displayValue: stockSummaryMoney(finalNetDifference, true), kind: 'net' },
      { label: 'Status', value: status, displayValue: status, kind: 'status' },
      { label: 'Remarks', value: remarks, displayValue: remarks, kind: 'remarks' }
    ];
  }

  function stockSummaryCellClass(key) {
    if (/^dms/i.test(key)) return 'stock-summary-dms-cell';
    if (/^physical/i.test(key)) return 'stock-summary-physical-cell';
    if (/^excess/i.test(key)) return 'stock-summary-excess-cell';
    if (/^short/i.test(key)) return 'stock-summary-short-cell';
    if (/^net/i.test(key)) return 'stock-summary-net-cell';
    return 'stock-summary-category-cell';
  }

  function renderStockSummaryTable(columns, rows, totalRows, reportType = activeReportType()) {
    const keys = columns && columns.length ? columns : [
      { header: 'Category', key: 'category' },
      { header: 'Value', key: 'dmsValue' },
      { header: 'Part Lines', key: 'dmsPartLines' },
      { header: 'Quantity', key: 'dmsQuantity' },
      { header: 'Value', key: 'physicalValue' },
      { header: 'Part Lines', key: 'physicalPartLines' },
      { header: 'Quantity', key: 'physicalQuantity' },
      { header: 'Value', key: 'excessValue' },
      { header: 'Part Lines', key: 'excessPartLines' },
      { header: 'Value', key: 'shortValue' },
      { header: 'Part Lines', key: 'shortPartLines' },
      { header: 'Value', key: 'netDifference' }
    ];
    const table = $('#reportTable');
    const wrap = $('#reportTableWrap');
    if (table) table.dataset.reportType = reportType || '';
    if (wrap) wrap.dataset.reportType = reportType || '';
    const widths = [150, 128, 82, 96, 128, 82, 96, 110, 82, 110, 82, 118];
    let colgroup = $('colgroup', table);
    if (!colgroup) {
      colgroup = document.createElement('colgroup');
      table.insertBefore(colgroup, table.firstChild);
    }
    colgroup.innerHTML = widths.map((width, index) => {
      const key = reportColumnKey(keys[index], index);
      return `<col data-col-index="${index}" data-col-key="${escapeHtml(key)}" style="width:${width}px;min-width:${Math.min(width, 82)}px">`;
    }).join('');
    applyReportTableWidth(table);

    const filteredRows = reportVisibleRows(rows || []);
    const pageRows = filteredRows.slice(0, 500);
    const summary = state.reportTableSummary || {};
    const sections = state.reportTableSections || {};
    const metaRows = Array.isArray(summary.metadata) && summary.metadata.length
      ? summary.metadata
      : Array.isArray(sections.metadata) ? sections.metadata : [];
    const title = summary.title || sections.title || 'Stock Summary Report';
    const reconciliationRows = stockSummaryReconciliationRows(summary, sections);
    const reconciliationTitle = reconciliationRows.length ? 'Inventory Reconciliation Summary' : title;
    const metaMarkup = metaRows.map((item) => `
      <tr class="stock-summary-meta-row">
        <th colspan="3" class="stock-summary-meta-label">${escapeHtml(item.label || '')} :</th>
        <td colspan="9" class="stock-summary-meta-value">${escapeHtml(item.value || '')}</td>
      </tr>
    `).join('');
    const reconciliationMarkup = reconciliationRows.map((item) => `
      <tr class="stock-summary-summary-row stock-summary-summary-${escapeHtml(item.kind || 'normal')}">
        <th colspan="4" class="stock-summary-summary-label">${escapeHtml(item.label || '')} :</th>
        <td colspan="8" class="stock-summary-summary-value">${escapeHtml(item.displayValue !== undefined && item.displayValue !== null ? item.displayValue : (item.value === undefined || item.value === null ? '' : item.value))}</td>
      </tr>
    `).join('');
    $('#reportHead').innerHTML = `
      <tr class="stock-summary-app-title-row">
        <th colspan="${keys.length}" class="stock-summary-app-title-cell">Daksh Inventory Solution V2</th>
      </tr>
      <tr class="stock-summary-title-row">
        <th colspan="${keys.length}" class="stock-summary-title-cell">${escapeHtml(title)}</th>
      </tr>
      ${metaMarkup}
      <tr class="stock-summary-service-row">
        <th colspan="${keys.length}" class="stock-summary-service-cell">${escapeHtml(reconciliationTitle)}</th>
      </tr>
      ${reconciliationMarkup}
      <tr class="stock-summary-group-row">
        <th rowspan="2" data-col-key="category" class="stock-summary-category-head">Category</th>
        <th colspan="3" class="stock-summary-dms-head">DMS Stock</th>
        <th colspan="3" class="stock-summary-physical-head">Physical Stock as Counted</th>
        <th colspan="2" class="stock-summary-excess-head">Excess Found</th>
        <th colspan="2" class="stock-summary-short-head">Short Found</th>
        <th class="stock-summary-net-head">Net Difference</th>
      </tr>
      <tr class="stock-summary-subhead-row">
        ${keys.slice(1).map((column, index) => {
          const key = reportColumnKey(column, index + 1);
          return `<th data-col-key="${escapeHtml(key)}" class="${stockSummaryCellClass(key).replace('-cell', '-head')}">${escapeHtml(column.header || '')}</th>`;
        }).join('')}
      </tr>
    `;
    $('#reportRows').innerHTML = pageRows.map((row) => {
      const isTotal = row.rowType === 'total';
      return `
        <tr class="${isTotal ? 'stock-summary-grand-total-row' : 'stock-summary-matrix-row'}">
          ${keys.map((column) => {
            const key = reportColumnKey(column);
            const value = key === 'category' ? row[key] : stockSummaryNumber(row[key]);
            return `<td class="${stockSummaryCellClass(key)}" data-type="${key === 'category' ? 'text' : 'number'}" title="${escapeHtml(value)}">${escapeHtml(value)}</td>`;
          }).join('')}
        </tr>
      `;
    }).join('');
    setText('reportCount', `${pageRows.length} shown${filteredRows.length !== pageRows.length ? ` of ${filteredRows.length}` : ''}${totalRows ? ` | ${totalRows} total` : ''}`);
    refreshReportTableLayout();
    enhanceCoreTables();
  }

  async function loadReport(options = {}) {
    const useCache = options.useCache !== false;
    const forceRefresh = options.forceRefresh === true;
    const showLoading = options.showLoading !== false;
    cancelScheduledReportLoad();
    const reportType = activeReportType();
    if (!reportType) {
      resetReportPreview('Select report type to load report automatically.');
      return;
    }
    if (!validateReportSelection(true)) {
      state.reportHasRun = false;
      return;
    }
    if (!hasReportCriteria()) {
      resetReportPreview('Select filters to load report automatically.');
      state.reportHasRun = false;
      return;
    }
    if (isProductGroupSummaryReport(reportType)) {
      const message = $('#reportMessage');
      const requestId = Date.now();
      state.reportLoadRequestId = requestId;
      if (state.reportAbortController) state.reportAbortController.abort('new-report-load');
      const reportController = typeof AbortController !== 'undefined' ? new AbortController() : null;
      state.reportAbortController = reportController;
      const summaryScopeKey = dashboardViewScopeKey();
      const savedSummary = state.dashboardProductGroupCache.get(summaryScopeKey);
      const hasSavedSummary = Boolean(savedSummary && (!forceRefresh && Date.now() - savedSummary.savedAt < 300000
        || state.dashboardProductGroupScopeKey === summaryScopeKey && state.dashboardProductGroupLoadedAt));
      if (savedSummary && !forceRefresh && Date.now() - savedSummary.savedAt < 300000) {
        state.dashboardProductGroupRows = savedSummary.rows;
        state.dashboardProductGroupLoadedAt = savedSummary.savedAt;
        state.dashboardProductGroupScopeKey = summaryScopeKey;
        renderProductGroupSummary();
      }
      state.reportLoading = true;
      state.lastReportType = reportType;
      saveReportState(true);
      setReportProductGroupSummaryVisible(true);
      if (!hasSavedSummary) {
        state.reportTableRows = [];
        state.reportTableColumns = [];
        state.reportTableTotalRows = 0;
        state.reportTableGrandTotal = null;
        state.reportTableSummary = null;
        state.reportTableSections = null;
        setProductGroupSummaryLoading();
        $('#reportHead').innerHTML = '';
        $('#reportRows').innerHTML = '<tr><td class="muted" colspan="12">Loading product group summary...</td></tr>';
        if ($('#reportTableSearch')) $('#reportTableSearch').value = '';
        setText('reportCount', 'Loading...');
      }
      $('#reportShow').disabled = true;
      if (showLoading && message) {
        message.className = 'form-message loading';
        message.textContent = 'Loading product group summary...';
      }
      try {
        const rows = await loadDashboardProductGroupSummary({ force: forceRefresh, signal: reportController ? reportController.signal : undefined });
        if (state.reportLoadRequestId !== requestId) return;
        state.reportLoaded = true;
        state.reportHasRun = true;
        renderProductGroupSummary();
        renderProductGroupDetails({ rows: [], totals: {} });
        if (message) {
          message.className = 'form-message success';
          message.textContent = `Loaded ${wholeNumber(Array.isArray(rows) ? rows.length : (state.dashboardProductGroupRows || []).length)} product group rows.`;
        }
      } catch (error) {
        if (state.reportLoadRequestId !== requestId) return;
        if (error.name === 'AbortError') return;
        state.reportLoaded = false;
        state.reportHasRun = false;
        if (!hasSavedSummary) clearProductGroupSummaryState();
        if (message) {
          message.className = 'form-message error';
          message.textContent = error.message || 'Product group summary failed';
        }
        toast(error.message || 'Product group summary failed', 'error');
      } finally {
        if (state.reportLoadRequestId === requestId) {
          state.reportLoading = false;
          if (state.reportAbortController === reportController) state.reportAbortController = null;
        }
        updateReportButtons();
      }
      return;
    }
    let url = CSV_REPORT_TYPES.has(reportType) ? partsRefreshTemplatePreviewPath() : reportPath();
    if (forceRefresh) {
      const joiner = url.includes('?') ? '&' : '?';
      url = `${url}${joiner}refresh=true&_=${Date.now()}`;
    }
    const cacheKey = reportCacheKey(url, reportType);
    const cached = !forceRefresh && useCache ? cachedReport(cacheKey) : null;
    if (cached) {
      if (state.reportAbortController) state.reportAbortController.abort();
      state.reportLoading = false;
      state.reportAbortController = null;
      state.lastReportType = reportType;
      saveReportState(true);
      applyReportData(cached, reportType);
      updateReportButtons();
      return;
    }
    const message = $('#reportMessage');
    const requestId = Date.now();
    state.reportLoadRequestId = requestId;
    if (state.reportAbortController) state.reportAbortController.abort('new-report-load');
    const reportController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    state.reportAbortController = reportController;
    state.reportLoading = true;
    state.lastReportType = reportType;
    saveReportState(true);
    $('#reportTitle').textContent = REPORT_TITLES[reportType];
    const reportTitle = REPORT_TITLES[reportType] || 'Report';
    $('#reportTitle').textContent = reportTitle;
    if (showLoading && message) {
      message.className = 'form-message loading';
      message.textContent = 'Loading report...';
    }
    if (showLoading && !state.reportLoaded) {
      $('#reportHead').innerHTML = '';
      $('#reportRows').innerHTML = '<tr><td class="muted" colspan="12">Loading report...</td></tr>';
      setText('reportCount', 'Loading...');
    }
    $('#reportShow').disabled = true;
    try {
      const data = await api(url, {
        ...(reportController ? { signal: reportController.signal } : {}),
        timeoutMs: REPORT_PREVIEW_TIMEOUT_MS
      });
      if (state.reportLoadRequestId !== requestId) return;
      if (useCache) rememberReportCache(cacheKey, data);
      applyReportData(data, reportType);
    } catch (error) {
      if (state.reportLoadRequestId !== requestId) return;
      if (error.name === 'AbortError') return;
      state.reportLoaded = Boolean(state.reportTableRows.length);
      state.reportHasRun = Boolean(state.reportTableRows.length);
      if (!state.reportTableRows.length) {
        $('#reportRows').innerHTML = `<tr><td class="muted" colspan="12">${escapeHtml(error.message || 'Report API failed')}</td></tr>`;
        setText('reportCount', '0 rows');
      }
      if (message) {
        message.className = 'form-message error';
        message.textContent = error.message || 'Report API failed';
      }
      toast(error.message || 'Report API failed', 'error');
    } finally {
      if (state.reportLoadRequestId === requestId) {
        state.reportLoading = false;
        if (state.reportAbortController === reportController) state.reportAbortController = null;
      }
      updateReportButtons();
    }
  }

  function setReportTab(type, options = {}) {
    if (!REPORT_TITLES[type]) return;
    if (!isReportTypePermitted(type)) {
      const fallback = permittedReportTypes()[0] || '';
      if (fallback && fallback !== type) return setReportTab(fallback, options);
      const select = $('#reportTypeSelect');
      if (select) select.value = '';
      state.lastReportType = '';
      resetReportPreview('This report is not permitted for your account.');
      return;
    }
    if (type === 'local-parts') {
      state.localPartsReportPage = 1;
      const statusFilter = $('#reportFilters [name="status"]');
      if (statusFilter && !statusFilter.value) statusFilter.value = 'ACTIVE';
    }
    if ($('#localPartsReportPagination')) $('#localPartsReportPagination').hidden = true;
    cancelScheduledReportLoad();
    if (state.reportAbortController) state.reportAbortController.abort('report-tab-changed');
    state.reportLoadRequestId = Date.now();
    state.reportLoading = false;
    state.reportAbortController = null;
    state.lastReportType = type;
    if ($('#newPartHistoryPanel')) $('#newPartHistoryPanel').hidden = true;
    if ($('#reportTypeSelect')) $('#reportTypeSelect').value = type;
    $$('.report-tab').forEach((button) => button.classList.toggle('active', button.dataset.reportType === type));
    $('#reportTitle').textContent = REPORT_TITLES[type];
    setReportProductGroupSummaryVisible(isProductGroupSummaryReport(type));
    ensureActiveReportTabVisible();
    applyReportScanModeDefaults();
    loadReportFilterSettings(type).catch((error) => console.warn('Report filter settings failed', error));
    resetReportPreview(CSV_REPORT_TYPES.has(type) ? 'Select filters to load report automatically.' : 'Select filters to load report automatically.');
    if (options.persist !== false) saveReportState(false);
  }

  function readReportTabWidths() {
    try {
      return JSON.parse(sessionStorage.getItem(REPORT_TAB_WIDTHS_KEY) || '{}') || {};
    } catch (error) {
      return {};
    }
  }

  function saveReportTabWidth(type, width) {
    try {
      const widths = readReportTabWidths();
      widths[type] = Math.max(88, Math.round(width));
      sessionStorage.setItem(REPORT_TAB_WIDTHS_KEY, JSON.stringify(widths));
    } catch (error) {
      console.warn('Report tab width not saved', error.message);
    }
  }

  function measureTabText(button) {
    const measurer = document.createElement('span');
    const style = window.getComputedStyle(button);
    measurer.style.position = 'fixed';
    measurer.style.left = '-9999px';
    measurer.style.top = '-9999px';
    measurer.style.visibility = 'hidden';
    measurer.style.whiteSpace = 'nowrap';
    measurer.style.font = style.font;
    measurer.textContent = button.textContent || '';
    document.body.appendChild(measurer);
    const width = Math.ceil(measurer.getBoundingClientRect().width) + 34;
    measurer.remove();
    return Math.min(280, Math.max(88, width));
  }

  function autoFitReportTab(button) {
    if (!button) return;
    const width = measureTabText(button);
    button.style.setProperty('--report-tab-width', `${width}px`);
    saveReportTabWidth(button.dataset.reportType, width);
    ensureTabVisible(button);
  }

  function ensureTabVisible(button) {
    const scroller = $('#reportTabsScroller');
    if (!scroller || !button) return;
    const left = button.offsetLeft;
    const right = left + button.offsetWidth;
    if (left < scroller.scrollLeft) scroller.scrollLeft = left;
    if (right > scroller.scrollLeft + scroller.clientWidth) scroller.scrollLeft = right - scroller.clientWidth;
  }

  function ensureActiveReportTabVisible() {
    ensureTabVisible($('.report-tab.active'));
  }

  function scrollReportTabs(direction) {
    const scroller = $('#reportTabsScroller');
    if (!scroller) return;
    const amount = Math.max(180, Math.floor(scroller.clientWidth * 0.75));
    const maxLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
    const nextLeft = Math.min(maxLeft, Math.max(0, scroller.scrollLeft + direction * amount));
    scroller.scrollTo({ left: nextLeft, behavior: 'smooth' });
  }

  function initReportTabs() {
    const scroller = $('#reportTabsScroller');
    if (!scroller) {
      setReportTab(initialReportType(), { persist: false });
      return;
    }
    const widths = readReportTabWidths();
    scroller.innerHTML = Object.entries(REPORT_TITLES).map(([type, title]) => {
      const width = Number(widths[type] || 0);
      const style = width ? ` style="--report-tab-width:${width}px"` : '';
      return `<button class="report-tab" type="button" role="tab" data-report-type="${escapeHtml(type)}" title="${escapeHtml(title)}"${style}>${escapeHtml(title)}</button>`;
    }).join('');
    $$('.report-tab', scroller).forEach((button) => {
      button.addEventListener('click', () => setReportTab(button.dataset.reportType));
      button.addEventListener('dblclick', () => autoFitReportTab(button));
    });
    $('#reportTabsLeft')?.addEventListener('click', () => scrollReportTabs(-1));
    $('#reportTabsRight')?.addEventListener('click', () => scrollReportTabs(1));
    scroller.addEventListener('wheel', (event) => {
      const horizontalIntent = event.shiftKey || Math.abs(event.deltaX) > Math.max(6, Math.abs(event.deltaY) * 1.25);
      if (!horizontalIntent) return;
      const delta = event.deltaX || (event.shiftKey ? event.deltaY : 0);
      if (Math.abs(delta) < 4) return;
      event.preventDefault();
      const maxLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
      scroller.scrollLeft = Math.min(maxLeft, Math.max(0, scroller.scrollLeft + delta));
    }, { passive: false });
    setReportTab(initialReportType(), { persist: false });
  }

  function readReportLayoutPrefs() {
    try {
      const specific = localStorage.getItem(reportLayoutStorageKey());
      if (specific) return normalizeReportLayoutPrefs(JSON.parse(specific));
      return normalizeReportLayoutPrefs(JSON.parse(localStorage.getItem(REPORT_LAYOUT_KEY) || '{}'));
    } catch (error) {
      return defaultReportLayout();
    }
  }

  function saveReportLayoutPrefs(prefs) {
    localStorage.setItem(reportLayoutStorageKey(), JSON.stringify({ ...readReportLayoutPrefs(), ...prefs }));
  }

  function applyReportLayout(layout, dimensions = {}) {
    // This function is deprecated. The report page now uses the standard global layout.
    // The layout is no longer user-configurable to ensure consistency.
    const reports = $('#reports');
    if (!reports) return;
    reports.classList.remove('report-layout-full', 'report-layout-compact', 'report-layout-split', 'report-layout-drag');
    // All pages now use the same layout defined in global-layout.css
    // No dynamic classes or styles are needed here.
  }

  function resetReportLayout() {
    const prefs = readReportLayoutPrefs();
    saveReportLayoutPrefs({ ...prefs, layout: 'full', width: '100%', height: 'auto' });
    applyReportLayout('full', { width: '100%', height: 'auto' });
    if (state.reportTableRows.length || state.reportTableColumns.length) {
      renderReportTable(state.reportTableColumns, state.reportTableRows, state.reportTableTotalRows, state.reportTableGrandTotal, activeReportType());
    }
  }

  function resetReportColumns() {
    saveReportLayoutPrefs({ ...readReportLayoutPrefs(), columnOrder: [], columnWidths: {} });
    localStorage.removeItem(`daksh_table_report_${activeReportType() || 'default'}`);
    if (state.reportTableRows.length || state.reportTableColumns.length) {
      renderReportTable(state.reportTableColumns, state.reportTableRows, state.reportTableTotalRows, state.reportTableGrandTotal, activeReportType());
    }
  }

  function saveCurrentReportLayout() {
    // This function is deprecated as the layout is no longer user-configurable.
    toast('Report layout saved');
  }

  function initReportLayout() {
    // This function is deprecated. The report layout is now fixed and standardized.
    // The resizable/draggable layout has been removed for consistency.
    const wrap = $('#reportTableWrap');
    $('#reportHead')?.addEventListener('pointerdown', (event) => {
      const grip = event.target.closest('.report-col-resize');
      if (!grip) return;
      event.preventDefault();
      const th = grip.closest('th');
      const index = Number(th.dataset.colIndex);
      const key = th.dataset.colKey || `col${index}`;
      const table = $('#reportTable');
      const col = $(`col[data-col-index="${index}"]`, table);
      const startX = event.clientX;
      const startWidth = th.getBoundingClientRect().width;
      const reportType = activeReportType();
      const onMove = (moveEvent) => {
        const width = Math.max(70, startWidth + moveEvent.clientX - startX);
        th.style.width = `${Math.round(width)}px`;
        if (col) col.style.width = `${Math.round(width)}px`;
        applyReportTableWidth(table);
      };
      const onUp = (upEvent) => {
        const width = Math.max(70, startWidth + upEvent.clientX - startX);
        saveReportColumnWidth(reportType, key, width);
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        refreshReportTableLayout();
      };
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
    });
    $('#reportHead')?.addEventListener('dblclick', (event) => {
      const grip = event.target.closest('.report-col-resize');
      if (!grip) return;
      event.preventDefault();
      event.stopPropagation();
      const th = grip.closest('th');
      autoFitReportColumn(Number(th?.dataset.colIndex), th?.dataset.colKey || '', activeReportType());
    });
    wrap?.addEventListener('wheel', (event) => {
      if (event.ctrlKey) return;
      const horizontalIntent = event.shiftKey || Math.abs(event.deltaX) > Math.max(6, Math.abs(event.deltaY) * 1.25);
      if (!horizontalIntent) return;
      const delta = event.deltaX || (event.shiftKey ? event.deltaY : 0);
      if (Math.abs(delta) < 4) return;
      const maxLeft = Math.max(0, wrap.scrollWidth - wrap.clientWidth);
      const nextLeft = Math.min(maxLeft, Math.max(0, wrap.scrollLeft + delta));
      if (nextLeft === wrap.scrollLeft) return;
      event.preventDefault();
      wrap.scrollLeft = nextLeft;
    }, { passive: false });
    $('#reportHead')?.addEventListener('click', (event) => {
      if (event.target.closest('.report-col-resize')) return;
      const button = event.target.closest('.report-sort-button');
      const th = button?.closest('th[data-col-key]');
      if (!th) return;
      const reportType = activeReportType();
      const key = th.dataset.colKey || '';
      const current = activeReportSort(reportType);
      state.reportSort = {
        reportType,
        key,
        direction: current.key === key && current.direction === 'asc' ? 'desc' : 'asc'
      };
      renderReportTable(state.reportTableColumns, state.reportTableRows, state.reportTableTotalRows, state.reportTableGrandTotal, reportType);
    });
    $('#reportHead')?.addEventListener('dragstart', (event) => {
      if (event.target.closest('.report-col-resize')) {
        event.preventDefault();
        return;
      }
      const th = event.target.closest('th[data-col-key]');
      if (!th) return;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', th.dataset.colKey);
      th.classList.add('dragging');
    });
    $('#reportHead')?.addEventListener('dragover', (event) => {
      if (event.target.closest('th[data-col-key]')) event.preventDefault();
    });
    $('#reportHead')?.addEventListener('drop', (event) => {
      const target = event.target.closest('th[data-col-key]');
      const sourceKey = event.dataTransfer.getData('text/plain');
      if (!target || !sourceKey || sourceKey === target.dataset.colKey) return;
      event.preventDefault();
      const current = $$('th[data-col-key]', $('#reportHead')).map((th) => th.dataset.colKey);
      const next = current.filter((key) => key !== sourceKey);
      next.splice(next.indexOf(target.dataset.colKey), 0, sourceKey);
      saveReportColumnOrder(next);
      renderReportTable(state.reportTableColumns, state.reportTableRows, state.reportTableTotalRows, state.reportTableGrandTotal, activeReportType());
    });
    $('#reportHead')?.addEventListener('dragend', () => {
      $$('#reportHead th.dragging').forEach((th) => th.classList.remove('dragging'));
    });
  }

  function reconciliationNumber(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  // Both screens must use the same whole-audit dashboard valuation snapshot.
  function reconciliationDashboardSnapshot(data, summary, requestedDealer, startedAt) {
    const dealer = cleanDealerCode(requestedDealer);
    const auditId = clean(summary.auditId || '');
    const incoming = data?.stats;
    if (!incoming || data.success !== true || cleanDealerCode(data.dealerCode) !== dealer
      || clean(data.auditId || '') !== auditId || !auditId || data.range !== 'audit') return null;
    const sameDashboard = selectedDashboardRange() === 'audit'
      && cleanDealerCode(dashboardScopeDealerCode()) === dealer
      && clean(activeAuditIdForDealer(dealer)) === auditId;
    if (!sameDashboard || !state.dashboardLoaded || state.dashboardLoadedScopeKey !== dashboardViewScopeKey()) return incoming;
    // A dashboard refresh completed while reconciliation was loading. Do not replace it
    // with a potentially older response. The cards and reconciliation use that newer snapshot.
    if (state.dashboardLastLoadedAt >= startedAt && state.dashboardStats) return state.dashboardStats;
    if (state.dashboardLoadPromise) return incoming;
    state.dashboardStats = incoming;
    updateDashboardCards(incoming);
    // The newer API already includes these detail aggregates; do not make more requests.
    if (data.reconciliationSummary) renderDashboardReconciliation(data.reconciliationSummary);
    if (data.scanSourceCounts) renderDashboardEntrySources({
      counts: data.scanSourceCounts, percentages: data.scanSourcePercentages,
      total: Object.values(data.scanSourceCounts).reduce((sum, count) => sum + Number(count || 0), 0)
    });
    if (Number.isFinite(Number(data.activeBinCount))) setDashboardKpiValue('dashActiveBins', wholeNumber(data.activeBinCount));
    if (Array.isArray(data.topBins)) renderDashboardTopBins(data.topBins);
    updateDashboardRefreshMeta('Stock valuation updated from reconciliation; refresh for the full dashboard.');
    return incoming;
  }

  function setReconciliationSummary(summary = {}, stats = state.reconDashboardStats, rowCount = state.reconRows.length) {
    const valuation = summary.valuationSummary || {};
    const reportDmsQty = reconciliationNumber(summary.totalDmsStockQty ?? summary.dmsStock, 0);
    const reportActualQty = reconciliationNumber(summary.totalActualScannedQty ?? summary.physicalStock ?? summary.actualStock, 0);
    const dmsQty = reconciliationNumber(stats?.dealerStockDmsQty ?? reportDmsQty, reportDmsQty);
    const actualQty = reconciliationNumber(stats?.physicalBinStockQty ?? reportActualQty, reportActualQty);
    const netVariance = actualQty - dmsQty;
    const coverage = dmsQty > 0 ? (actualQty / dmsQty) * 100 : 0;
    const partLineCount = dealerStockSummaryCount({
      partLineCount: summary.totalPartsUploaded ?? stats?.dealerStockPartLines ?? stats?.uploadedPartLineCount
    });
    const hasDmsValue = Object.hasOwn(valuation, 'totalDmsDlcValue');
    const hasPhysicalValue = Object.hasOwn(valuation, 'totalPhysicalDlcValue');
    const stockValue = hasDmsValue ? valuation.totalDmsDlcValue :
      (stats?.systemStockValue ?? stats?.dealerStockValue ?? stats?.masterStockValue ?? stats?.totalSystemValue ?? summary.totalInventoryValue);
    const scanValue = hasPhysicalValue ? valuation.totalPhysicalDlcValue :
      (stats?.actualStockValueDLC ?? stats?.totalScannedValue ?? summary.actualStockValueDLC);
    const displayValuation = (value, subtotal) => value !== null && value !== undefined
      ? money2(value) : (subtotal !== null && subtotal !== undefined ? `${money2(subtotal)} (subtotal)` : 'Pending');
    const totalRows = Math.max(0, Math.trunc(reconciliationNumber(rowCount, 0)));

    setText('dealerStockUploadedLineCount', wholeNumber(partLineCount));
    setText('dealerStockUploadedDmsQty', wholeNumber(dmsQty));
    setText('dealerStockUploadedSystemValue', `₹ ${money2(stockValue)}`);
    const scanValueAvailable = stats?.actualStockValueDLC != null || stats?.totalScannedValue != null;
    setText('reconScanValue', scanValueAvailable ? `₹ ${money2(scanValue)}${stats?.physicalDlcIncomplete ? ' (Partial)' : ''}` : '—');
    setText('reconPhysical', wholeNumber(actualQty));
    setText('reconNet', wholeNumber(netVariance));
    setText('reconQuantityCoverage', `${coverage.toLocaleString('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`);
    setText('reconMatched', wholeNumber(summary.totalMatchedParts || 0));
    setText('reconShortageParts', wholeNumber(summary.totalShortageParts || 0));
    setText('reconExcessParts', wholeNumber(summary.totalExcessParts || 0));
    setText('reconTotalRows', wholeNumber(totalRows));
    setText('reconSummaryLastUpdated', state.reconLastUpdatedAt ? compactDateTime(state.reconLastUpdatedAt) : '-');

    setText('reconSummaryPartsUploaded', wholeNumber(summary.totalPartsUploaded || 0));
    setText('reconSummaryDms', wholeNumber(reportDmsQty));
    setText('reconSummaryPhysical', wholeNumber(reportActualQty));
    setText('reconSummaryMatched', wholeNumber(summary.totalMatchedParts || 0));
    setText('reconSummaryShortageParts', wholeNumber(summary.totalShortageParts || 0));
    setText('reconSummaryExcessParts', wholeNumber(summary.totalExcessParts || 0));
    setText('reconSummaryFast', wholeNumber(summary.totalFastMovingParts || 0));
    setText('reconSummarySlow', wholeNumber(summary.totalSlowMovingParts || 0));
    setText('reconSummaryDead', wholeNumber(summary.totalDeadStockParts || 0));
    setText('reconSummaryInventoryValue', displayValuation(hasDmsValue ? valuation.totalDmsDlcValue : summary.totalInventoryValue,
      valuation.totalDmsDlcValueKnownSubtotal));
    setText('reconSummaryShortageValue', displayValuation(valuation.totalShortValue ?? summary.totalShortageValue,
      valuation.totalShortValueKnownSubtotal));
    setText('reconSummaryExcessValue', displayValuation(valuation.totalExcessValue ?? summary.totalExcessValue,
      valuation.totalExcessValueKnownSubtotal));
    setText('reconSummaryNotInDms', wholeNumber(summary.totalScannedButNotInDms || 0));
    setText('reconSummaryExcess', wholeNumber(summary.excess || 0));
    setText('reconSummaryShort', wholeNumber(summary.short || 0));
    setText('reconSummaryNet', wholeNumber(summary.netDifference || 0));
    setText('reconSummaryMrp', displayValuation(valuation.totalVarianceMrpValue ?? summary.varianceMrp,
      valuation.totalVarianceMrpValueKnownSubtotal));
    setText('reconSummaryDlc', displayValuation(valuation.totalVarianceDlcValue ?? summary.varianceDlc,
      valuation.totalVarianceDlcValueKnownSubtotal));
  }

  function dealerStockSummaryCount(summary = {}) {
    return Math.max(0, Math.trunc(Number(
      summary.partLineCount ??
      summary.totalPartsUploaded ??
      summary.rows ??
      summary.total ??
      summary.savedCount ??
      0
    ) || 0));
  }

  function dealerStockLineRangeText(total) {
    const count = dealerStockSummaryCount({ partLineCount: total });
    return count > 0 ? `1-${count}` : '0';
  }

  function setDealerStockUploadSummary(summary = {}) {
    const partLineCount = dealerStockSummaryCount(summary);
    const dmsStock = Number(summary.totalDmsStockQty ?? summary.dmsStockQty ?? summary.dmsStock ?? 0);
    const scopedStats = state.reconDashboardStats
      && cleanDealerCode(state.reconDashboardStats.dealerCode || '') === activeReconDealer()
      ? state.reconDashboardStats
      : null;
    const stockValue = Number(
      scopedStats?.systemStockValue ??
      scopedStats?.dealerStockValue ??
      summary.systemStockValue ??
      summary.stockValue ??
      summary.dmsStockValueDLC ??
      summary.totalDmsStockValue ??
      0
    );
    setText('dealerStockUploadedLineCount', wholeNumber(partLineCount));
    setText('dealerStockUploadedLineRange', summary.lineRange?.text || dealerStockLineRangeText(partLineCount));
    setText('dealerStockUploadedDmsQty', stockQuantityText(dmsStock));
    setText('dealerStockUploadedSystemValue', `₹ ${money2(stockValue)}`);
  }

  function activeReconDealer() {
    return cleanDealerCode($('#reconDealer')?.value || $('#dealerStockDealer')?.value || '');
  }

  function renderDealerStockReview() {
    state.stockReviewPartSearch?.destroy();
    state.stockReviewPartSearch = null;
    const review = state.dealerStockReview;
    const panel = $('#dealerStockReview');
    if (!panel) return;
    panel.hidden = !review;
    if (!review) return;
    const rows = review.rows || [];
    const committed = review.committed || new Set();
    const selectedExceptions = review.selectedExceptions || new Set();
    const valid = rows.filter(row => row.status === 'VALID' && !committed.has(row.rowNumber));
    const selected = valid.filter(row => !review.excluded.has(row.rowNumber));
    const query = clean($('#stockReviewSearch')?.value).toUpperCase();
    const filter = $('#stockReviewFilter')?.value || 'ALL';
    const filtered = rows.filter(row => !committed.has(row.rowNumber) && (filter === 'ALL' || row.status === filter) && (!query || `${row.partNumber} ${row.partDescription}`.toUpperCase().includes(query)));
    const pages = Math.max(1, Math.ceil(filtered.length / 50));
    review.page = Math.min(review.page || 1, pages);
    const start = (review.page - 1) * 50;
    const pageRows = filtered.slice(start, start + 50);
    setText('dealerStockReviewScope', `${review.dealerCode} · ${review.file.name}`);
    setText('stockReviewTotal', wholeNumber(rows.length));
    setText('stockReviewValid', wholeNumber(rows.filter(row => row.status === 'VALID').length));
    setText('stockReviewWrong', wholeNumber(rows.filter(row => row.status === 'WRONG_PART').length));
    setText('stockReviewMissing', wholeNumber(rows.filter(row => row.status === 'MISSING_PRICE').length));
    setText('stockReviewRejected', wholeNumber(rows.filter(row => row.status === 'REJECTED').length));
    setText('stockReviewDuplicate', wholeNumber(rows.filter(row => ['DUPLICATE', 'ALREADY_UPLOADED', 'SOURCE_ALREADY_CORRECTED'].includes(row.status)).length));
    setText('stockReviewSelectedCount', wholeNumber(selected.length + selectedExceptions.size));
    setText('stockReviewQty', stockQuantityText(selected.reduce((sum, row) => sum + Number(row.dmsStock || 0), 0)));
    setText('stockReviewDlc', `₹ ${money2(selected.reduce((sum, row) => sum + Number(row.dmsStock || 0) * Number(row.dlc || 0), 0))}`);
    setText('stockReviewMrp', `₹ ${money2(selected.reduce((sum, row) => sum + Number(row.dmsStock || 0) * Number(row.mrp || 0), 0))}`);
    setText('stockReviewSelected', `${selected.length} valid row(s) ready to upload. ${selectedExceptions.size} exception(s) selected for correction; invalid rows cannot upload until revalidated.`);
    setText('stockReviewPageLabel', `Showing ${filtered.length ? start + 1 : 0}-${start + pageRows.length} of ${filtered.length}`);
    $('#stockReviewPrev').disabled = review.page <= 1;
    $('#stockReviewNext').disabled = review.page >= pages;
    const busy = state.dealerStockTransferring || state.dealerStockConfirming;
    $('#stockReviewRevalidate').disabled = Boolean(busy) || review.dealerCode !== activeReconDealer() || !rows.some(row => !committed.has(row.rowNumber));
    $('#stockReviewConfirm').disabled = Boolean(busy) || !selected.length || review.dealerCode !== activeReconDealer();
    $('#stockReviewUseDealer').disabled = !rows.some(row => !committed.has(row.rowNumber) && cleanDealerCode(row.dealerCode) !== review.dealerCode);
    const selectedFiltered = filtered.filter(row => row.status === 'VALID' ? !review.excluded.has(row.rowNumber) : selectedExceptions.has(row.rowNumber));
    $('#stockReviewSelectAll').checked = filtered.length > 0 && selectedFiltered.length === filtered.length;
    $('#stockReviewSelectAll').indeterminate = selectedFiltered.length > 0 && selectedFiltered.length < filtered.length;
    $('#stockReviewRows').innerHTML = pageRows.map(row => `<tr>
      <td><input type="checkbox" data-stock-select="${row.rowNumber}" aria-label="Select Excel row ${row.rowNumber} ${row.status === 'VALID' ? 'for upload' : 'for correction'}" ${row.status === 'VALID' ? !review.excluded.has(row.rowNumber) ? 'checked' : '' : selectedExceptions.has(row.rowNumber) ? 'checked' : ''}></td>
      <td>${row.rowNumber}${dealerStockValidationBadge(review, row)}</td>
      <td><input data-stock-row="${row.rowNumber}" data-stock-field="dealerCode" value="${escapeHtml(row.dealerCode || '')}" aria-label="Dealer code at Excel row ${row.rowNumber}" ${row.status === 'VALID' ? 'readonly' : ''}></td>
      <td><div class="stock-review-part-edit"><input data-stock-row="${row.rowNumber}" data-stock-field="partNumber" value="${escapeHtml(row.partNumber || '')}" title="${escapeHtml(row.partNumber || '')}" aria-label="Part number at Excel row ${row.rowNumber}"><button type="button" class="btn light" data-stock-edit="${row.rowNumber}" aria-label="Edit part number at Excel row ${row.rowNumber}">Edit</button></div></td>
      <td data-stock-description="${row.rowNumber}">${escapeHtml(row.partDescription || '')}</td>
      <td><input type="number" min="0" step="any" data-stock-row="${row.rowNumber}" data-stock-field="dmsStock" value="${escapeHtml(row.originalDmsStock ?? row.dmsStock ?? '')}" title="Source: ${escapeHtml(row.originalDmsStock ?? row.dmsStock ?? '')} ${escapeHtml(row.dmsStockUnit || '')}; inventory: ${escapeHtml(row.inventoryQty ?? row.dmsStock ?? '')} ${escapeHtml(row.quantityUnit || '')}" aria-label="DMS quantity at Excel row ${row.rowNumber}">${row.quantityUnit ? `<small>${escapeHtml(row.dmsStockUnit || row.quantityUnit)} → ${escapeHtml(row.quantityUnit)}</small>` : ''}</td>
      <td>${row.status === 'VALID' || review.rowValidation?.[row.rowNumber]?.isValidated ? `₹ ${money2(row.dlc)}` : '—'}</td><td>${row.status === 'VALID' || review.rowValidation?.[row.rowNumber]?.isValidated ? `₹ ${money2(row.mrp)}` : '—'}</td>
      <td title="${escapeHtml(review.rowValidation?.[row.rowNumber]?.validationError || row.reason || '')}">${escapeHtml(review.rowValidation?.[row.rowNumber]?.validationError || row.reason || row.status)}</td>
    </tr>`).join('') || '<tr><td colspan="9">No rows remain for review.</td></tr>';
    enhanceDataTable($('#dealerStockReviewTable'), 'daksh_table_dealer_stock_review');
  }

  function dealerStockValidationBadge(review, row) {
    const validation = review.rowValidation?.[row.rowNumber];
    if (!validation?.isEdited) return '';
    if (validation.isValidated && validation.validationStatus === 'VALIDATED') return '<span class="stock-review-corrected" title="Verified against Part Master">✓ Corrected &amp; Validated</span>';
    if (validation.validationStatus === 'ALREADY_UPLOADED') return '<span class="stock-review-invalid" title="This part is already in uploaded stock">✗ Already Uploaded</span>';
    if (validation.validationStatus === 'SOURCE_ALREADY_CORRECTED') return '<span class="stock-review-invalid" title="This original Excel part was already corrected">✗ Already Corrected</span>';
    if (validation.validationStatus === 'INVALID') return '<span class="stock-review-invalid" title="Part Master validation failed">✗ Invalid Part Number</span>';
    return '<span class="stock-review-pending" title="Waiting for Part Master validation">● Pending Validation</span>';
  }

  async function validateDealerStockPart(review, rowNumber) {
    const row = review.rows.find(item => item.rowNumber === rowNumber);
    const partNumber = clean(row?.partNumber).toUpperCase();
    if (!partNumber) return;
    try {
      const response = await api(`/api/parts/suggestions?${new URLSearchParams({ q: partNumber, dealerCode: review.dealerCode, limit: '1' })}`);
      if (state.dealerStockReview !== review || clean(row.partNumber).toUpperCase() !== partNumber) return;
      const parts = response.parts || response.suggestions || response.rows || [];
      const match = parts.find(part => clean(part.partNumber || part.part || '').toUpperCase() === partNumber);
      const validation = review.rowValidation ||= {};
      const entry = validation[rowNumber] || (validation[rowNumber] = { isEdited: true });
      if (match && Number(match.dlc) > 0 && Number(match.mrp) > 0) {
        const stock = await api(`/api/reconciliation/stock-preview?${new URLSearchParams({ dealerCode: review.dealerCode, partNumber,
          sourcePartNumber: review.originalPartNumbers?.[rowNumber] || '' })}`);
        if (state.dealerStockReview !== review || clean(row.partNumber).toUpperCase() !== partNumber) return;
        if (stock.sourceAlreadyCorrected) {
          review.selectedExceptions.delete(rowNumber);
          entry.validationStatus = 'SOURCE_ALREADY_CORRECTED'; entry.isValidated = false; entry.isSelected = false;
          entry.validationError = `Original part ${review.originalPartNumbers?.[rowNumber]} was already corrected and uploaded as ${stock.correctedPartNumber}. It cannot be corrected again.`;
          row.reason = entry.validationError;
          renderDealerStockReview();
          return;
        }
        if (stock.alreadyUploaded) {
          review.selectedExceptions.delete(rowNumber);
          entry.validationStatus = 'ALREADY_UPLOADED'; entry.isValidated = false; entry.isSelected = false;
          entry.validationError = `Part ${partNumber} is already uploaded for this dealer and audit.`;
          row.reason = entry.validationError;
          renderDealerStockReview();
          return;
        }
        row.partDescription = clean(match.partDescription || match.partName || match.description || '');
        row.dlc = Number(match.dlc); row.mrp = Number(match.mrp);
        entry.validationStatus = 'VALIDATED'; entry.isValidated = true; entry.validationError = '';
        const dealerMatches = cleanDealerCode(row.dealerCode) === review.dealerCode;
        if (dealerMatches) review.selectedExceptions.add(rowNumber);
        else review.selectedExceptions.delete(rowNumber);
        entry.isSelected = dealerMatches;
        row.reason = dealerMatches
          ? 'Validated against Part Master. Validate and Transfer will verify again before saving.'
          : `Part validated, but dealer code ${row.dealerCode} does not match selected dealer ${review.dealerCode}. Correct dealer code before transfer.`;
      } else {
        row.partDescription = match ? clean(match.partDescription || match.partName || match.description || '') : '';
        entry.validationStatus = 'INVALID'; entry.isValidated = false;
        entry.validationError = match ? 'DLC or MRP is missing in Part Master' : 'Part number not found in Part Master';
        row.reason = entry.validationError;
      }
      renderDealerStockReview();
    } catch (_) {
      if (state.dealerStockReview !== review || clean(row.partNumber).toUpperCase() !== partNumber) return;
      const entry = (review.rowValidation ||= {})[rowNumber] ||= { isEdited: true };
      entry.validationStatus = 'PENDING'; entry.isValidated = false; entry.validationError = 'Part Master or uploaded-stock validation could not be completed';
      renderDealerStockReview();
    }
  }

  function isReconciliationDealerSelect(select) {
    return Boolean(select && (select.id === 'reconDealer' || select.id === 'dealerStockDealer'));
  }

  function clearReconciliationScope(message = 'Select a dealer with an active audit to load reconciliation stock.') {
    state.reconValuationSummary = null;
    state.reconRows = [];
    state.reconDashboardStats = null;
    state.reconLastUpdatedAt = null;
    renderDealerStockPreview([]);
    renderDealerStockErrors([]);
    setDealerStockUploadSummary({});
    setReconciliationSummary({}, null, 0);
    renderReconciliationRows();
    const notice = $('#dealerStockUploadMessage');
    if (notice) { notice.className = 'form-message'; notice.textContent = message; }
  }

  function renderDealerStockErrors(errorRows = [], skippedCount = errorRows.length, truncated = false) {
    const box = $('#dealerStockErrorReport');
    if (!box) return;
    const rows = Array.isArray(errorRows) ? errorRows : [];
    if (!rows.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = `
      <div class="stock-error-title">Skipped rows: ${escapeHtml(skippedCount || rows.length)}${truncated ? `, showing first ${rows.length}` : ''}</div>
      <div class="table-wrap compact-error-table">
        <table>
          <thead><tr><th>Row</th><th>Part Number</th><th>Dealer Code</th><th>Error</th></tr></thead>
          <tbody>${rows.map((row) => `
            <tr>
              <td>${escapeHtml(row.rowNumber || '')}</td>
              <td>${partLink(row.partNumber || row.part || row.normalizedPartNumber || '')}</td>
              <td>${escapeHtml(row.dealerCode || '')}</td>
              <td>${escapeHtml(row.message || '')}</td>
            </tr>
          `).join('')}</tbody>
        </table>
      </div>
    `;
  }

  function renderDealerStockPreview(rows = [], total = rows.length, summary = {}) {
    const safeRows = Array.isArray(rows) ? rows : [];
    const totalRows = dealerStockSummaryCount({ partLineCount: summary.partLineCount ?? summary.totalPartsUploaded ?? summary.rows ?? total ?? safeRows.length });
    const fallbackSummary = {
      partLineCount: totalRows,
      dmsStock: safeRows.reduce((sum, row) => sum + Number(row.dmsStock || row.systemQty || 0), 0),
      stockValue: safeRows.reduce((sum, row) => sum + Number(row.stockValue || 0), 0)
    };
    setDealerStockUploadSummary({ ...fallbackSummary, ...summary, partLineCount: totalRows });
  }

  async function loadDealerStockPreview() {
    if (!reconciliationFunctionAllowed('recon-excel-upload')) return null;
    const dealerCode = activeReconDealer();
    if (!dealerCode || dealerCode === 'ALL') throw new Error('Select Dealer Code first');
    const data = await api(`/api/reconciliation/stock-preview?dealerCode=${encodeURIComponent(dealerCode)}`);
    if (activeReconDealer() !== dealerCode) return null;
    renderDealerStockPreview(data.stock || [], data.total || 0, data.summary || {});
    renderDealerStockErrors([]);
    const message = $('#dealerStockUploadMessage');
    if (message) {
      message.className = (data.stock || []).length ? 'form-message success' : 'form-message';
      const lineRange = data.summary?.lineRange?.text || dealerStockLineRangeText(data.total || 0);
      message.textContent = (data.stock || []).length ? `Loaded ${data.total || 0} uploaded DMS stock row(s) for ${dealerCode}. ${data.invalidCount || 0} require Part Master correction. Line range ${lineRange}.` : `No uploaded DMS stock found for ${dealerCode}.`;
    }
    loadReconciliation({ silent: true }).catch(() => undefined);
    return data;
  }

  async function uploadDealerStock(form, messageSelector = '#dealerStockUploadMessage') {
    if (form.dataset.uploading === 'true') return null;
    form.dataset.uploading = 'true';
    const submitButton = form.querySelector('[type="submit"]');
    if (submitButton) submitButton.disabled = true;
    const dealerCode = cleanDealerCode($('[name="dealerCode"]', form)?.value || '');
    const message = $(messageSelector);
    try {
      if (!dealerCode) throw new Error('Select Dealer Code first');
      const file = $('[name="file"]', form)?.files?.[0];
      if (!file) throw new Error('Choose the Dealer Stock Excel/CSV file first');
      const previous = state.dealerStockReview;
      if (previous && (previous.dealerCode !== dealerCode || previous.file !== file)) state.dealerStockReview = null;
      if (message) {
        message.className = 'form-message loading';
        message.textContent = 'Validating dealer stock against Part Master...';
      }
      const uploadId = window.crypto?.randomUUID ? window.crypto.randomUUID() : `stock-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      state.dealerStockUploadId = uploadId;
      const uploadBody = new FormData(form);
      uploadBody.set('progressId', uploadId);
      uploadBody.set('corrections', JSON.stringify(state.dealerStockReview?.corrections || {}));
      const data = await api(`/api/reconciliation/upload-stock?dealerCode=${encodeURIComponent(dealerCode)}`, { method: 'POST', body: uploadBody });
      if (activeReconDealer() !== dealerCode || $('[name="file"]', form)?.files?.[0] !== file) return null;
      const current = state.dealerStockReview;
      state.dealerStockReview = {
        dealerCode, file, rows: data.reviewRows || [], corrections: state.dealerStockReview?.corrections || {},
        excluded: current?.excluded || new Set(), committed: current?.committed || new Set(),
        selectedExceptions: current?.selectedExceptions || new Set(), rowValidation: current?.rowValidation || {}, page: current?.page || 1,
        originalPartNumbers: current?.originalPartNumbers || Object.fromEntries((data.reviewRows || []).map(row => [row.rowNumber, row.partNumber]))
      };
      (data.reviewRows || []).forEach(row => {
        if (row.status === 'ALREADY_UPLOADED' || row.status === 'SOURCE_ALREADY_CORRECTED') {
          state.dealerStockReview.selectedExceptions.delete(row.rowNumber);
          state.dealerStockReview.excluded.add(row.rowNumber);
        }
        if (row.status !== 'VALID' && state.dealerStockReview.rowValidation[row.rowNumber]) {
          Object.assign(state.dealerStockReview.rowValidation[row.rowNumber], {
            validationStatus: row.status, isValidated: false, isSelected: false, validationError: row.reason || ''
          });
        }
        if (row.status === 'VALID' && current?.rows?.find(previousRow => previousRow.rowNumber === row.rowNumber)?.status === 'PENDING') {
          state.dealerStockReview.excluded.delete(row.rowNumber);
        }
        if (row.status === 'VALID') state.dealerStockReview.selectedExceptions.delete(row.rowNumber);
      });
      // Invalid rows are already present in the editable review grid. Do not
      // render the same rows again in the separate skipped-rows panel.
      const errorPanel = $('#dealerStockErrorReport');
      if (errorPanel) { errorPanel.hidden = true; errorPanel.innerHTML = ''; }
      renderDealerStockReview();
      if (message) {
        const uploadedCount = (data.reviewRows || []).filter(row => row.status === 'ALREADY_UPLOADED' || row.status === 'SOURCE_ALREADY_CORRECTED').length;
        message.className = uploadedCount ? 'form-message error' : 'form-message success';
        message.textContent = uploadedCount
          ? `${uploadedCount} part(s) already uploaded or corrected earlier for this dealer and audit. These rows cannot be transferred again; review the remaining rows below.`
          : data.message || 'Validated for review. No stock was saved.';
      }
      return data;
    } finally {
      state.dealerStockUploadId = '';
      form.dataset.uploading = 'false';
      if (submitButton) submitButton.disabled = false;
    }
  }

  function syncReconDealer(dealerCode) {
    const value = cleanDealerCode(dealerCode || '');
    ['#reconDealer', '#dealerStockDealer'].forEach((selector) => {
      const select = $(selector);
      if (select) select.value = value;
    });
    if (state.dealerStockReview && state.dealerStockReview.dealerCode !== value) {
      state.dealerStockReview = null;
      renderDealerStockReview();
    }
    const history = $('#stockUploadHistory');
    if (history) { history.hidden = true; history.replaceChildren(); }
  }

  function activateReconciliationTab(target) {
    const targetTab = $(`.recon-tab[data-recon-tab="${target}"]`);
    if (!targetTab || targetTab.hidden || targetTab.classList.contains('hidden') || !document.getElementById(target)) return;
    $$('.recon-tab').forEach((item) => {
      const active = item === targetTab;
      item.classList.toggle('active', active);
      item.setAttribute('aria-selected', String(active));
    });
    $$('.recon-panel').forEach((panel) => {
      const active = panel.id === target;
      panel.classList.toggle('active', active);
      panel.hidden = !active;
    });
  }

  async function deleteDealerStock() {
    const dealerCode = activeReconDealer();
    if (!dealerCode || dealerCode === 'ALL') throw new Error('Select Dealer Code first');
    if (!window.confirm(`Delete old DMS stock for dealer ${dealerCode}?`)) return;
    const data = await api(`/api/reconciliation/stock?dealerCode=${encodeURIComponent(dealerCode)}`, { method: 'DELETE' });
    renderDealerStockPreview([]);
    renderDealerStockErrors([]);
    state.reconRows = [];
    state.reconDashboardStats = null;
    state.reconLastUpdatedAt = null;
    setDealerStockUploadSummary({});
    setReconciliationSummary({}, null, 0);
    renderReconciliationRows();
    toast(data.message || 'Dealer stock deleted');
  }

  async function reprocessReconciliation() {
    const dealerCode = activeReconDealer();
    if (!dealerCode || dealerCode === 'ALL') throw new Error('Select Dealer Code first');
    const data = await api(`/api/reconciliation/reprocess?dealerCode=${encodeURIComponent(dealerCode)}`, { method: 'POST', body: {} });
    setReconciliationSummary(data.summary || {});
    await loadReconciliation({ silent: true });
    toast(data.message || 'Reconciliation reprocessed');
    return data;
  }

  function reconciliationStatusClass(status = '') {
    const text = String(status || '').toLowerCase();
    if (/matched/.test(text)) return 'matched';
    if (/shortage|pending/.test(text)) return 'shortage';
    if (/excess/.test(text)) return 'excess';
    if (/manual|not in dms|new/.test(text)) return 'manual';
    return '';
  }

  function reconciliationValue(...values) {
    for (const value of values) {
      if (value === undefined || value === null || value === '') continue;
      const number = Number(value);
      if (Number.isFinite(number)) return number;
    }
    return 0;
  }

  function renderReconciliationRows() {
    const rows = Array.isArray(state.reconRows) ? state.reconRows : [];
    const totalRows = rows.length;
    const totalPages = Math.max(1, Math.ceil(totalRows / state.reconPageSize));
    state.reconPage = Math.max(1, Math.min(state.reconPage || 1, totalPages));
    const start = totalRows ? (state.reconPage - 1) * state.reconPageSize : 0;
    const visibleRows = rows.slice(start, start + state.reconPageSize);
    const body = $('#reconRows');
    if (body) {
      body.innerHTML = visibleRows.map((row) => {
        const status = row.dashboardCategory === 'pending' ? 'Pending' : (row.status || '');
        const dmsValue = row.dmsDlcValue ?? row.dmsStockValue ?? row.stockValueDlc ?? row.stockValue;
        const scannedValue = row.actualDlcValue ?? row.actualStockValue ?? row.finalInventoryValue;
        const dlcValue = row.dlc ?? row.dlp;
        const displayAmount = value => value === null || value === undefined ? 'Pending' : money2(value);
        return `
          <tr>
            <td>${partLink(row.partNumber || row.partNo)}</td>
            <td>${escapeHtml(row.partDescription || row.partName || '')}</td>
            <td>${escapeHtml(row.productCategory || 'Uncategorized')}</td>
            <td>${escapeHtml(stockQuantityText(row.dmsStock || 0))}${row.quantityUnit ? ` ${escapeHtml(row.quantityUnit)}` : ''}</td>
            <td>${escapeHtml(wholeNumber(row.actualStock ?? row.physicalStock ?? 0))}</td>
            <td>${escapeHtml(wholeNumber(row.variance ?? row.netDifference ?? 0))}</td>
            <td><span class="recon-status ${reconciliationStatusClass(status)}">${escapeHtml(status)}</span></td>
            <td>${escapeHtml(money2(row.mrp || 0))}</td>
            <td>${escapeHtml(displayAmount(dlcValue))}</td>
            <td>${escapeHtml(displayAmount(dmsValue))}</td>
            <td>${escapeHtml(displayAmount(scannedValue))}</td>
            <td>${escapeHtml(row.binLocation || row.bin || '')}</td>
            <td>${escapeHtml(row.movementType || '')}</td>
            <td>${escapeHtml(row.movementStatus || row.fastSlowDeadStatus || '')}</td>
          </tr>
        `;
      }).join('') || '<tr><td colspan="14" class="muted">No reconciliation data found for selected dealer/filter</td></tr>';
      enhanceDataTable($('#reconciliationReportTable'), 'daksh_table_reconciliation_report');
    }
    setText('reconReportCount', `(${wholeNumber(totalRows)} records)`);
    setText('reconPageSummary', totalRows ? `Showing ${wholeNumber(start + 1)} to ${wholeNumber(start + visibleRows.length)} of ${wholeNumber(totalRows)} records` : 'Showing 0 of 0 records');
    setText('reconPageInfo', `Page ${wholeNumber(state.reconPage)} of ${wholeNumber(totalPages)}`);
    const previous = $('#reconPrevPage');
    const next = $('#reconNextPage');
    if (previous) previous.disabled = state.reconPage <= 1;
    if (next) next.disabled = state.reconPage >= totalPages;
  }

  function reconciliationFunctionAllowed(key) {
    if (normalizeUiRole(state.user?.role) === 'super_admin') return true;
    const access = state.effectiveAccess[`function:${key}`];
    return state.effectiveAccessLoaded && access?.show === true && access?.view === true;
  }

  async function loadReconciliation(options = {}) {
    if (!reconciliationFunctionAllowed('recon-final-summary')) return;
    const silent = Boolean(options.silent);
    const requestedDrilldown = dashboardDrilldownLabel(options.drilldown || state.reconDashboardDrilldown)
      ? (options.drilldown || state.reconDashboardDrilldown)
      : '';
    const dealerCode = activeReconDealer();
    const message = $('#reconMessage');
    if (!dealerCode || dealerCode === 'ALL') {
      state.reconRows = [];
      state.reconDashboardStats = null;
      state.reconLastUpdatedAt = null;
      renderReconciliationRows();
      setReconciliationSummary({}, null, 0);
      if (message && !silent) {
        message.className = 'form-message';
        message.textContent = 'Select Dealer Code to load the reconciliation report.';
      }
      state.reconLoaded = false;
      return;
    }
    if (message && !silent) {
      message.className = 'form-message loading';
      message.textContent = 'Loading reconciliation report...';
    }
    syncReconDealer(dealerCode);
    const params = new URLSearchParams(queryFromForm($('#reconFilters')));
    if (!params.get('dealerCode')) params.set('dealerCode', dealerCode);
    if (requestedDrilldown) {
      // Category selection must include physical-only excess rows. The server still
      // enforces dealer and audit scope; this filter only narrows the returned rows.
      params.delete('dealerStockOnly');
      params.delete('status');
    } else {
      params.set('dealerStockOnly', '1');
    }
    const query = params.toString();
    const dashboardParams = new URLSearchParams();
    dashboardParams.set('dealerCode', dealerCode);
    if (params.get('auditId')) dashboardParams.set('auditId', params.get('auditId'));
    dashboardParams.set('range', 'audit');
    const snapshotStartedAt = Date.now();
    const [data, dashboardData] = await Promise.all([
      api(`/api/reconciliation/report?${query}`),
      api(`/api/scans/dashboard?${dashboardParams.toString()}`).catch(() => null)
    ]);
    if (cleanDealerCode(activeReconDealer()) !== cleanDealerCode(dealerCode)) return;
    const summary = data.summary || {};
    state.reconAuditId = summary.auditId || params.get('auditId') || '';
    state.reconSnapshotId = data.snapshotId || summary.snapshotId || summary.valuationSummary?.snapshotId || '';
    const allRows = Array.isArray(data.rows) ? data.rows : [];
    state.reconRows = requestedDrilldown
      ? allRows.filter((row) => dashboardReconciliationCategory(row) === requestedDrilldown)
        .map((row) => ({ ...row, dashboardCategory: requestedDrilldown }))
      : allRows;
    state.reconValuationSummary = summary;
    state.reconDashboardStats = reconciliationDashboardSnapshot(dashboardData, summary, dealerCode, snapshotStartedAt);
    state.reconLastUpdatedAt = new Date();
    state.reconPage = 1;
    renderReconciliationRows();
    setReconciliationSummary(summary, state.reconDashboardStats, state.reconRows.length);
    if (message && !silent) {
      message.className = state.reconRows.length ? 'form-message success' : 'form-message error';
      const drilldownLabel = dashboardDrilldownLabel(requestedDrilldown);
      message.textContent = state.reconRows.length
        ? (drilldownLabel ? `${state.reconRows.length} ${drilldownLabel.toLowerCase()} reconciliation record(s) loaded.` : `${state.reconRows.length} reconciliation row(s) loaded.`)
        : (drilldownLabel ? `No ${drilldownLabel.toLowerCase()} reconciliation records found for this dealer and audit.` : (data.message || 'No reconciliation data found for selected filter'));
    }
    state.reconLoaded = true;
  }

  function reconciliationExportQuery(format, full = false) {
    const params = new URLSearchParams(queryFromForm($('#reconFilters')));
    const dealerCode = activeReconDealer();
    if (dealerCode) params.set('dealerCode', dealerCode);
    if (state.reconAuditId) params.set('auditId', state.reconAuditId);
    if (state.reconSnapshotId) params.set('snapshotId', state.reconSnapshotId);
    params.set('dealerStockOnly', '1');
    params.set('format', format);
    if (full) params.set('full', '1');
    else params.set('report', $('#reconExportType')?.value || 'dealer');
    return params.toString();
  }

  function clearPartSearch(message = '') {
    state.partSearchRequestId += 1;
    state.masterSearch = { ...state.masterSearch, q: '', page: 1, limit: 10, total: 0 };
    state.masterSearchRows = [];
    state.partMasterSelected.clear();
    const rows = $('#partMasterRows');
    if (rows) rows.innerHTML = '<tr><td colspan="13" class="muted">No parts loaded</td></tr>';
    $('#partMasterResultsCard').hidden = false;
    $('#partMasterCount').textContent = 'Total Parts: 0';
    $('#partListRange').textContent = '0 - 0 of 0';
    $('#partPageInfo').textContent = 'Page 1 of 1';
    $('#partPageButtons').innerHTML = '';
    $('#partSelectAll').checked = false;
    $('#partPrevPageBtn').disabled = true;
    $('#partNextPageBtn').disabled = true;
    const box = $('#partSearchMessage');
    if (box) {
      box.className = 'form-message';
      box.textContent = message;
    }
  }

  function partSearchParams(page = 1) {
    const form = $('#partSearchForm');
    const payload = form ? formObject(form) : {};
    const params = new URLSearchParams();
    ['partNumber', 'category', 'group', 'year', 'model'].forEach((key) => {
      const value = String(payload[key] || '').trim();
      if (value) params.set(key, value);
    });
    const min = $('#partMrpMinFilter')?.value.trim() || '';
    const max = $('#partMrpMaxFilter')?.value.trim() || '';
    if (min || max) params.set('mrp', min && max ? `${min}-${max}` : min === '0' || max === '0' ? '0' : min ? `>=${min}` : `<=${max}`);
    params.set('page', String(page));
    params.set('limit', String(state.masterSearch.limit || 10));
    params.set('sort', state.masterSearch.sort || 'partNumber');
    params.set('direction', state.masterSearch.direction || 'asc');
    return params;
  }

  function hasPartSearchFilter() {
    const params = partSearchParams(1);
    return ['partNumber', 'category', 'group', 'year', 'model', 'mrp'].some((key) => params.has(key));
  }

  async function loadParts(page = 1) {
    const requestId = ++state.partSearchRequestId;
    const params = partSearchParams(page);
    state.masterSearch = { ...state.masterSearch, q: params.get('partNumber') || '', page, limit: state.masterSearch.limit || 10 };
    const box = $('#partSearchMessage');
    if (!hasPartSearchFilter()) {
      state.masterSearchRows = [];
      $('#partMasterResultsCard').hidden = true;
      $('#partMasterRows').innerHTML = '';
      if (box) {
        box.className = 'form-message';
        box.textContent = 'Enter search criteria to load catalogue parts.';
      }
      return;
    }
    if (box) {
      box.className = 'form-message loading';
      box.textContent = 'Searching master data...';
    }
    const data = await api(`/api/master/search?${params.toString()}`);
    if (requestId !== state.partSearchRequestId) return;
    state.masterSearchRows = data.parts || [];
    state.masterSearch.total = Number(data.total || 0);
    $('#partMasterResultsCard').hidden = false;
    $('#partMasterRows').innerHTML = state.masterSearchRows.map((part, index) => {
      const code = String(part.partNumber || part.partNo || '');
      const checked = state.partMasterSelected.has(code) ? 'checked' : '';
      const updated = part.updatedAt || part.uploadedAt || part.createdAt;
      const canEdit = partMasterActionAllowed('edit');
      const canDelete = partMasterActionAllowed('delete');
      return `<tr><td><input class="part-row-select" type="checkbox" data-part-number="${escapeHtml(code)}" ${checked} aria-label="Select ${escapeHtml(code)}"></td>
        <td>${(page - 1) * state.masterSearch.limit + index + 1}</td><td>${partLink(code)}</td><td>${escapeHtml(part.partDescription || part.partName || '')}</td>
        <td>${escapeHtml(part.productCategory || part.category || '')}</td><td>${escapeHtml(part.productGroup || '')}</td><td>${escapeHtml(part.model || '')}</td>
        <td>${escapeHtml(part.manufacturingYear || part.year || '')}</td><td>${escapeHtml(money(part.mrp))}</td><td>${escapeHtml(money(part.dlc))}</td><td>${escapeHtml(wholeNumber(part.moq || 0))}</td>
        <td>${updated ? escapeHtml(new Date(updated).toLocaleDateString()) : '—'}</td><td>${canEdit ? `<button class="btn part-row-edit" data-part-number="${escapeHtml(code)}" type="button" aria-label="Edit ${escapeHtml(code)}">✎</button>` : ''}${canDelete ? `<button class="btn danger-soft part-row-delete" data-part-number="${escapeHtml(code)}" type="button" aria-label="Delete ${escapeHtml(code)}">▣</button>` : ''}</td></tr>`;
    }).join('') || '<tr><td colspan="13" class="muted">No matching master catalogue parts found</td></tr>';
    enhanceDataTable($('#partMasterResultTable'), 'daksh_table_part_master_results');
    const totalPages = Math.max(Number(data.totalPages || 1), 1);
    $('#partPageInfo').textContent = `Page ${data.page || page} of ${totalPages} | ${data.total || 0} records`;
    $('#partMasterCount').textContent = `Total Parts: ${wholeNumber(data.total || 0)}`;
    const start = data.total ? (page - 1) * state.masterSearch.limit + 1 : 0;
    const end = Math.min(page * state.masterSearch.limit, Number(data.total || 0));
    $('#partListRange').textContent = `${wholeNumber(start)} - ${wholeNumber(end)} of ${wholeNumber(data.total || 0)}`;
    $('#partPageButtons').innerHTML = Array.from({ length: Math.min(totalPages, 5) }, (_, i) => {
      const p = Math.max(1, Math.min(totalPages - 4, page - 2)) + i;
      return `<button class="btn ${p === page ? 'primary' : 'light'} part-page-button" type="button" data-page="${p}">${p}</button>`;
    }).join('');
    $('#partSelectAll').checked = Boolean(state.masterSearchRows.length && state.masterSearchRows.every((part) => state.partMasterSelected.has(String(part.partNumber || part.partNo || ''))));
    $('#partPrevPageBtn').disabled = page <= 1;
    $('#partNextPageBtn').disabled = page >= totalPages;
    if (box) {
      box.className = state.masterSearchRows.length ? 'form-message success' : 'form-message error';
      box.textContent = state.masterSearchRows.length ? `${wholeNumber(data.total || 0)} master part(s) found.` : 'No master parts found';
    }
  }

  function setPartEntryMode(mode, part = {}) {
    const form = $('#partEntryForm');
    if (!form) return;
    form.elements.mode.value = mode;
    form.elements.partNumber.value = part.partNumber || part.partNo || '';
    form.elements.partNumber.readOnly = mode === 'edit';
    form.elements.partDescription.value = part.partDescription || part.partName || '';
    form.elements.category.value = part.productCategory || part.category || '';
    form.elements.productGroup.value = part.productGroup || '';
    form.elements.model.value = part.model || '';
    form.elements.year.value = part.manufacturingYear || part.year || '';
    form.elements.mrp.value = part.mrp ?? '';
    form.elements.dlc.value = part.dlc ?? '';
    form.elements.moq.value = part.moq ?? '';
    $('#partEntryTitle').textContent = mode === 'edit' ? '✎  Edit Part' : '＋  Add New Part';
    $('#cancelPartEditBtn').hidden = mode !== 'edit';
    $('#partEntryCard').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function csvCell(value) { return `"${String(value ?? '').replace(/"/g, '""')}"`; }

  async function submitPartEntry(event) {
    event.preventDefault();
    if (!isAdminUser()) return toast('Only administrators can add or edit master parts.', 'error');
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form).entries());
    const mode = data.mode;
    const headers = ['Part Number', 'Part Description', 'Category', 'Product Group', 'Model', 'Year', 'MRP', 'DLP', 'MOQ'];
    const values = [data.partNumber, data.partDescription, data.category, data.productGroup, data.model, data.year, data.mrp || '0', data.dlc || '0', data.moq || '0'];
    const file = new File([[headers, values].map((row) => row.map(csvCell).join(',')).join('\n')], 'part-master-entry.csv', { type: 'text/csv' });
    const body = new FormData(); body.append('file', file); body.set('mode', mode === 'edit' ? 'upsert' : 'add-missing');
    try {
      const result = await api('/api/master-catalogue/upload', { method: 'POST', body });
      if (mode === 'add' && Number(result.skippedExistingRowsCount || 0)) throw new Error('That part number already exists. Use Edit Part to change it.');
      form.reset(); setPartEntryMode('add'); await loadParts(1); await loadPartSearchFilters();
      toast(mode === 'edit' ? 'Part updated' : 'Part added', 'success');
    } catch (error) { toast(error.message || 'Could not save part.', 'error'); }
  }

  function setPartMasterRecordCount(count) {
    const numeric = Math.max(Number(count || 0), 0);
    state.masterCatalogueCount = numeric;
    const node = $('#partMasterRecordCount');
    if (node) node.textContent = `Part master records: ${wholeNumber(numeric)}`;
  }

  async function loadPartSearchFilters() {
    const data = await api('/api/master/filters');
    setPartMasterRecordCount(data.totalParts || data.masterCatalogueCount || 0);
    const fill = (id, values = [], label) => {
      const select = $(`#${id}`);
      if (!select) return;
      const selected = select.value;
      select.innerHTML = `<option value="">${label}</option>` + values.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join('');
      select.value = values.includes(selected) ? selected : '';
    };
    fill('partCategoryFilter', data.categories || [], 'All Categories');
    fill('partGroupFilter', data.groups || [], 'All Groups');
    fill('partModelFilter', data.models || [], 'All Models');
    fill('partYearFilter', data.years || [], 'All Years');
  }

  async function exportPartSearchResults() {
    const button = $('#partExportSearchBtn');
    if (button.disabled) return;
    button.disabled = true;
    try {
      const params = partSearchParams(1);
      params.delete('page');
      params.delete('limit');
      params.set('format', 'csv');
      await downloadGet(`/api/master/search?${params}`, 'Master_Part_Filtered_Results.csv', { timeoutMs: 300000 });
    } catch (error) {
      toast(error.message || 'Could not export filtered parts.', 'error');
    } finally {
      button.disabled = false;
    }
  }

  async function downloadCompletePartMaster() {
    if (state.partMasterExportInFlight || state.catalogueUploadInFlight) return;
    const button = $('#downloadCompletePartMasterBtn');
    const status = $('#partMasterExportStatus');
    state.partMasterExportInFlight = true;
    button.disabled = true;
    button.textContent = 'Preparing Download...';
    button.setAttribute('aria-busy', 'true');
    status.hidden = false;
    status.textContent = `Preparing complete Part Master... ${wholeNumber(state.masterCatalogueCount)} records`;
    let objectUrl;
    try {
      const response = await fetch(apiUrl('/api/master-catalogue/export'), {
        credentials: 'include', cache: 'no-store',
        headers: state.token ? { Authorization: `Bearer ${state.token}` } : {}
      });
      if (!response.ok || !String(response.headers.get('content-type') || '').includes('spreadsheetml.sheet')) {
        throw new Error('Complete Part Master could not be downloaded. Please try again or contact administrator.');
      }
      const blob = await response.blob();
      objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = resolveDownloadFileName(response, '/api/master-catalogue/export', 'Daksh_Complete_Part_Master.xlsx');
      document.body.appendChild(link);
      link.click();
      link.remove();
      const count = Number(response.headers.get('x-export-record-count'));
      status.textContent = Number.isFinite(count) ? `Complete Part Master downloaded: ${wholeNumber(count)} records` : 'Complete Part Master downloaded';
    } catch (error) {
      status.textContent = 'Complete Part Master could not be downloaded. Please try again or contact administrator.';
      toast(status.textContent, 'error');
    } finally {
      // Leave the Blob alive while the browser starts saving the attachment.
      if (objectUrl) setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
      state.partMasterExportInFlight = false;
      button.disabled = Boolean(state.catalogueUploadInFlight);
      button.textContent = 'Download Complete Part Master';
      button.setAttribute('aria-busy', 'false');
    }
  }

  function createCatalogueUploadSessionId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return `catalogue-upload-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function catalogueUploadProgressPercent(progress = {}) {
    const explicit = Number(progress.percent);
    if (Number.isFinite(explicit)) return Math.max(0, Math.min(100, explicit));
    const stage = String(progress.stage || '').toLowerCase();
    if (stage.includes('complete') || stage.includes('error') || stage.includes('blocked')) return 100;
    const processed = Number(progress.processedRows ?? 0);
    const total = Number(progress.totalRows ?? progress.fileRowsCount ?? 0);
    if (total > 0) return Math.max(0, Math.min(100, (processed / total) * 100));
    return 0;
  }

  function catalogueUploadProgressVariant(progress = {}, fallback = 'loading') {
    const stage = String(progress.stage || '').toLowerCase();
    if (stage.includes('error')) return 'error';
    if (stage.includes('complete') || stage === 'completed') return 'success';
    if (stage.includes('blocked') || stage.includes('warning')) return 'warning';
    return fallback;
  }

  function catalogueUploadProgressLabel(progress = {}) {
    if (String(progress.message || '').trim()) return String(progress.message).trim();
    const stage = String(progress.stage || '').toLowerCase();
    if (stage.includes('received')) return 'File received. Preparing upload...';
    if (stage.includes('parsed')) return 'Parsing catalogue file...';
    if (stage.includes('validat')) return 'Validating rows...';
    if (stage.includes('deleting')) return 'Deleting old catalogue...';
    if (stage.includes('writing-master')) return 'Saving master rows...';
    if (stage.includes('writing-price-history')) return 'Saving price history rows...';
    if (stage.includes('finalizing')) return 'Finalizing upload...';
    if (stage.includes('complete')) return 'Upload completed';
    if (stage.includes('error')) return 'Upload failed';
    return 'Uploading...';
  }

  function catalogueUploadProgressText(progress = {}) {
    const stage = String(progress.stage || '').toLowerCase();
    const parts = [];
    const fileRows = Number(progress.fileRowsCount ?? progress.totalRows ?? 0);
    const processedRows = Number(progress.processedRows ?? 0);
    const acceptedRowsCount = Number(progress.acceptedRowsCount ?? 0);
    const savedRowsCount = Number(progress.savedRowsCount ?? 0);
    const insertedRowsCount = Number(progress.insertedRowsCount ?? 0);
    const updatedRowsCount = Number(progress.updatedRowsCount ?? 0);
    const failedRowsCount = Number(progress.failedRowsCount ?? 0);
    const duplicateRowsCount = Number(progress.duplicateRowsCount ?? 0);
    const skippedExistingRowsCount = Number(progress.skippedExistingRowsCount ?? 0);
    const skippedMissingRowsCount = Number(progress.skippedMissingRowsCount ?? 0);
    const deletedOldRowsCount = Number(progress.deletedOldRowsCount ?? 0);
    const deletedPriceHistoryRowsCount = Number(progress.deletedPriceHistoryRowsCount ?? 0);
    const closedPriceHistoryRowsCount = Number(progress.closedPriceHistoryRowsCount ?? 0);
    const currentCount = Number(progress.currentMasterRecordCount ?? progress.finalMasterRecordCount ?? progress.masterCatalogueCount ?? 0);

    if (deletedOldRowsCount) parts.push(`Old catalogue deleted: ${wholeNumber(deletedOldRowsCount)} rows`);
    if (deletedPriceHistoryRowsCount) parts.push(`Price history deleted: ${wholeNumber(deletedPriceHistoryRowsCount)} rows`);
    if (closedPriceHistoryRowsCount) parts.push(`Price history preserved: ${wholeNumber(closedPriceHistoryRowsCount)} prior periods`);
    if (fileRows) parts.push(`File rows: ${wholeNumber(fileRows)}`);
    if (processedRows && !stage.includes('complete') && !stage.includes('error')) parts.push(`Processed: ${wholeNumber(processedRows)}`);
    if (acceptedRowsCount && !stage.includes('complete') && !stage.includes('error')) parts.push(`Valid rows: ${wholeNumber(acceptedRowsCount)}`);
    if (insertedRowsCount || updatedRowsCount) {
      parts.push(`Inserted: ${wholeNumber(insertedRowsCount)}`);
      parts.push(`Updated existing: ${wholeNumber(updatedRowsCount)}`);
    } else if (savedRowsCount || stage.includes('complete')) {
      parts.push(`Saved: ${wholeNumber(savedRowsCount)}`);
    }
    if (duplicateRowsCount) parts.push(`Duplicates merged: ${wholeNumber(duplicateRowsCount)}`);
    if (skippedExistingRowsCount) parts.push(`Existing skipped: ${wholeNumber(skippedExistingRowsCount)}`);
    if (skippedMissingRowsCount) parts.push(`Missing skipped: ${wholeNumber(skippedMissingRowsCount)}`);
    if (failedRowsCount || stage.includes('complete') || stage.includes('error')) parts.push(`Failed rows: ${wholeNumber(failedRowsCount)}`);
    if (currentCount) parts.push(`Final Part Master Records: ${wholeNumber(currentCount)}`);
    return parts.join(' | ');
  }

  function setCatalogueUploadProgress(progress = {}, options = {}) {
    const node = $('#catalogueUploadProgress');
    if (!node) return;
    const stage = String(progress.stage || options.stage || '').trim();
    const variant = catalogueUploadProgressVariant(progress, options.variant || 'loading');
    const percent = catalogueUploadProgressPercent(progress);
    const label = catalogueUploadProgressLabel(progress);
    const text = String(options.text || catalogueUploadProgressText(progress) || '').trim();
    const visible = options.visible !== false && Boolean(stage || label || text || progress.uploadId || state.catalogueUploadInFlight);

    if (progress.uploadId) state.catalogueUploadSessionId = String(progress.uploadId);
    state.catalogueUploadProgress = { ...state.catalogueUploadProgress, ...progress, stage, percent, message: label };
    state.catalogueUploadInFlight = variant === 'loading';

    node.hidden = !visible;
    node.className = `catalogue-upload-progress ${variant}`.trim();
    node.setAttribute('aria-busy', variant === 'loading' ? 'true' : 'false');

    const labelNode = $('#catalogueUploadProgressLabel');
    const percentNode = $('#catalogueUploadProgressPercent');
    const textNode = $('#catalogueUploadProgressText');
    const barNode = $('#catalogueUploadProgressBarFill');
    const progressBarNode = $('#catalogueUploadProgress .catalogue-upload-progress-bar');
    if (labelNode) labelNode.textContent = label;
    if (percentNode) percentNode.textContent = `${Math.round(percent)}%`;
    if (textNode) textNode.textContent = text;
    if (barNode) barNode.style.width = `${Math.round(percent)}%`;
    if (progressBarNode) progressBarNode.setAttribute('aria-valuenow', String(Math.round(percent)));
  }

  function setCatalogueUploadBusy(busy, progress = {}) {
    const form = $('#partUploadForm');
    const submitButtons = Array.from(document.querySelectorAll('#partUploadForm button[type="submit"]'));
    const deleteReuploadButton = $('#deleteReuploadCatalogueBtn');
    const deleteButton = $('#deleteCatalogueBtn');
    const exportButton = $('#downloadCompletePartMasterBtn');
    const fileInput = $('[name="file"]', form);
    const failedRowsButton = $('#downloadCatalogueFailedRowsBtn');
    if (form) {
      form.classList.toggle('is-uploading', Boolean(busy));
      form.setAttribute('aria-busy', busy ? 'true' : 'false');
    }
    if (fileInput) fileInput.disabled = Boolean(busy);
    submitButtons.forEach((button) => { button.disabled = Boolean(busy); });
    if (deleteReuploadButton) deleteReuploadButton.disabled = Boolean(busy);
    if (deleteButton) deleteButton.disabled = Boolean(busy);
    if (exportButton) exportButton.disabled = Boolean(busy || state.partMasterExportInFlight);
    if (failedRowsButton) failedRowsButton.disabled = Boolean(busy);
    state.catalogueUploadInFlight = Boolean(busy);
    updateAuditPriceRefreshUi();
    if (busy) {
      const uploadStats = $('#uploadStats');
      if (uploadStats) uploadStats.textContent = 'Upload in progress...';
      setCatalogueUploadProgress(progress, { visible: true, variant: 'loading' });
    }
  }

  function setCatalogueUploadMessage(message = '', variant = 'success') {
    const node = $('#catalogueUploadMessage');
    if (!node) return;
    if (!message) {
      node.hidden = true;
      node.className = 'form-message';
      node.textContent = '';
      return;
    }
    node.hidden = false;
    node.className = `form-message ${variant || 'success'}`;
    node.textContent = message;
  }

  function catalogueUploadFailureBreakdown(data = {}) {
    const reasons = data.failureReasons || data.failureReasonCounts || {};
    const entries = [
      ['Missing Part Number', Number(reasons['Missing Part Number'] || data.missingPartNumberCount || 0)],
      ['Blank mandatory fields', Number(reasons['Blank mandatory fields'] || data.blankMandatoryFieldsCount || data.blankRowsCount || 0)],
      ['Invalid MRP/DLC', Number(reasons['Invalid MRP/DLC'] || data.invalidMrpDlcCount || 0)],
      ['Invalid MOQ', Number(reasons['Invalid MOQ'] || data.invalidMoqCount || 0)],
      ['Duplicate conflict', Number(reasons['Duplicate conflict'] || data.duplicateConflictCount || data.duplicateRowsCount || 0)],
      ['Database insert error', Number(reasons['Database insert error'] || data.databaseInsertErrorCount || 0)]
    ].filter(([, count]) => count > 0);
    return entries.length ? `Failure reasons: ${entries.map(([label, count]) => `${label}: ${wholeNumber(count)}`).join(' | ')}` : '';
  }

  function catalogueUploadSkippedBreakdown(data = {}) {
    const reasons = data.skippedReasons || {};
    const entries = Object.entries(reasons).filter(([, count]) => Number(count) > 0);
    return entries.length ? `Skipped reasons: ${entries.map(([label, count]) => `${label}: ${wholeNumber(count)}`).join(' | ')}` : '';
  }

  function updateCatalogueUploadStats(data = {}, options = {}) {
    const action = String(options.action || 'upload');
    state.catalogueFailureDownloadId = String(data.failureDownloadId || '');
    const failedRowsButton = $('#downloadCatalogueFailedRowsBtn');
    if (failedRowsButton) failedRowsButton.hidden = !state.catalogueFailureDownloadId;
    const fileRowsCount = Number(data.fileRowsCount ?? data.totalRowsCount ?? data.totalRowsUploaded ?? data.uploadedRowsCount ?? 0);
    const insertedRowsCount = Number(data.insertedRowsCount ?? 0);
    const updatedRowsCount = Number(data.updatedRowsCount ?? data.updatedDuplicateCount ?? 0);
    const duplicateRowsCount = Number(data.duplicateRowsCount ?? data.duplicateMergedRowsCount ?? data.duplicateSkippedRows ?? 0);
    const failedRowsCount = Number(data.failedRowsCount ?? 0);
    const skippedExistingRowsCount = Number(data.skippedExistingRowsCount ?? 0);
    const skippedMissingRowsCount = Number(data.skippedMissingRowsCount ?? 0);
    const modeSkippedRowsCount = Number(data.modeSkippedRowsCount ?? (skippedExistingRowsCount + skippedMissingRowsCount));
    const savedRowsCount = Number(data.savedRowsCount ?? data.importedRowsCount ?? data.importedCount ?? (insertedRowsCount + updatedRowsCount));
    const currentCount = Number(data.currentMasterRecordCount ?? data.finalMasterRecordCount ?? data.masterCatalogueCount ?? savedRowsCount ?? 0);
    const deletedOldRowsCount = Number(data.deletedOldRowsCount ?? 0);
    const deletedPriceHistoryRowsCount = Number(data.deletedPriceHistoryRowsCount ?? 0);
    const closedPriceHistoryRowsCount = Number(data.closedPriceHistoryRowsCount ?? 0);
    const accountingGapCount = Number(data.accountingGapCount ?? 0);
    const selectedModeUpload = action === 'missing-upload' || action === 'price-update' || action === 'moq-update';
    const accountedClientRows = savedRowsCount + duplicateRowsCount + failedRowsCount + Number(data.skippedRowsCount ?? modeSkippedRowsCount);
    const mismatch = selectedModeUpload
      ? Boolean(accountingGapCount) || (fileRowsCount > 0 && accountedClientRows !== fileRowsCount)
      : Boolean(data.rowCountMismatch) || (action !== 'delete' && fileRowsCount > 0 && savedRowsCount !== fileRowsCount);
    const failureBreakdown = catalogueUploadFailureBreakdown(data);
    const skippedBreakdown = catalogueUploadSkippedBreakdown(data);
    setPartMasterRecordCount(currentCount);

    const summarySegments = [];
    if (action === 'delete' || action === 'delete-reupload') {
      summarySegments.push(`Old catalogue deleted: ${wholeNumber(deletedOldRowsCount)} rows`);
      if (deletedPriceHistoryRowsCount) summarySegments.push(`Price history deleted: ${wholeNumber(deletedPriceHistoryRowsCount)} rows`);
      if (closedPriceHistoryRowsCount) summarySegments.push(`Price history preserved: ${wholeNumber(closedPriceHistoryRowsCount)} prior periods`);
    }
    if (action === 'delete-reupload') summarySegments.push(`New catalogue uploaded: ${wholeNumber(savedRowsCount)} rows`);
    if (action !== 'delete') {
      summarySegments.push(`File rows: ${wholeNumber(fileRowsCount)}`);
      summarySegments.push(`Inserted: ${wholeNumber(insertedRowsCount)}`);
      summarySegments.push(`Updated existing: ${wholeNumber(updatedRowsCount)}`);
      summarySegments.push(`Duplicates merged: ${wholeNumber(duplicateRowsCount)}`);
      if (skippedExistingRowsCount) summarySegments.push(`Existing skipped: ${wholeNumber(skippedExistingRowsCount)}`);
      if (skippedMissingRowsCount) summarySegments.push(`Missing skipped: ${wholeNumber(skippedMissingRowsCount)}`);
      if (Number(data.skippedRowsCount || 0) > skippedExistingRowsCount + skippedMissingRowsCount) summarySegments.push(`Other skipped: ${wholeNumber(Number(data.skippedRowsCount) - skippedExistingRowsCount - skippedMissingRowsCount)}`);
      summarySegments.push(`Failed rows: ${wholeNumber(failedRowsCount)}`);
      summarySegments.push(`Final Part Master Records: ${wholeNumber(currentCount)}`);
    } else {
      summarySegments.push(`Final Part Master Records: ${wholeNumber(currentCount)}`);
    }
    const summary = summarySegments.filter(Boolean).join(' | ');
    $('#uploadStats').textContent = summary;
    const historyQuickLink = $('#uploadHistoryQuickLink');
    if (historyQuickLink && data.uploadId) {
      state.masterUploadHistory.uploadId = String(data.uploadId);
      const skippedCount = Number(data.skippedExistingRowsCount || data.skippedMissingRowsCount || 0);
      historyQuickLink.textContent = skippedCount
        ? `View ${wholeNumber(skippedCount)} existing skipped part${skippedCount === 1 ? '' : 's'}`
        : `View upload rows (${wholeNumber(fileRowsCount)})`;
      historyQuickLink.hidden = false;
      historyQuickLink.dataset.uploadId = String(data.uploadId);
    }

    if (action === 'delete' || action === 'delete-reupload' || fileRowsCount || savedRowsCount || failedRowsCount || duplicateRowsCount || currentCount || deletedOldRowsCount) {
      const variant = action === 'delete' ? 'warning' : (mismatch || accountingGapCount ? 'warning' : 'success');
      const lines = [];
      if (action === 'delete') {
        lines.push(`Old catalogue deleted: ${wholeNumber(deletedOldRowsCount)} rows`);
        lines.push(`Price history deleted: ${wholeNumber(deletedPriceHistoryRowsCount)} rows`);
        if (closedPriceHistoryRowsCount) lines.push(`Price history preserved: ${wholeNumber(closedPriceHistoryRowsCount)} prior periods`);
        lines.push(`Final Part Master Records: ${wholeNumber(currentCount)}`);
      } else {
        lines.push('Upload Completed');
        if (action === 'delete-reupload') {
          lines.push(`Old catalogue deleted: ${wholeNumber(deletedOldRowsCount)} rows`);
          lines.push(`New catalogue uploaded: ${wholeNumber(savedRowsCount)} rows`);
        }
        lines.push(`File rows: ${wholeNumber(fileRowsCount)}`);
        lines.push(`Successfully inserted: ${wholeNumber(insertedRowsCount)}`);
        lines.push(`Updated existing: ${wholeNumber(updatedRowsCount)}`);
        lines.push(`Duplicates merged: ${wholeNumber(duplicateRowsCount)}`);
        if (skippedExistingRowsCount) lines.push(`Existing skipped: ${wholeNumber(skippedExistingRowsCount)}`);
        if (skippedMissingRowsCount) lines.push(`Missing skipped: ${wholeNumber(skippedMissingRowsCount)}`);
        if (Number(data.skippedRowsCount || 0) > skippedExistingRowsCount + skippedMissingRowsCount) lines.push(`Other skipped: ${wholeNumber(Number(data.skippedRowsCount) - skippedExistingRowsCount - skippedMissingRowsCount)}`);
        lines.push(`Failed rows: ${wholeNumber(failedRowsCount)}`);
        lines.push(`Final Part Master Records: ${wholeNumber(currentCount)}`);
        if (failureBreakdown) lines.push(failureBreakdown);
        if (skippedBreakdown) lines.push(skippedBreakdown);
        if (accountingGapCount) lines.push(`Warning: ${wholeNumber(Math.abs(accountingGapCount))} rows were not accounted for.`);
        if (mismatch) lines.push('Upload completed with mismatch. Download failed rows to check missing parts.');
      }
      setCatalogueUploadMessage(lines.join('\n'), variant);
    } else if (data.message) {
      setCatalogueUploadMessage(data.message, data.success === false ? 'error' : 'warning');
    } else {
      setCatalogueUploadMessage('', 'success');
    }
  }

  function downloadCatalogueFailedRows() {
    if (!state.catalogueFailureDownloadId) return toast('No failed rows are available for download', 'error');
    return downloadGet(
      `/api/master-catalogue/upload-failures/${encodeURIComponent(state.catalogueFailureDownloadId)}`,
      'Master_Catalogue_Failed_Rows.xlsx'
    );
  }

  async function loadMasterUploadHistory(page = 1) {
    state.masterUploadHistory.batchesPage = Math.max(1, Number(page) || 1);
    const query = new URLSearchParams({ page: String(state.masterUploadHistory.batchesPage), limit: '20', search: state.masterUploadHistory.batchSearch,
      from: state.masterUploadHistory.from, to: state.masterUploadHistory.to, status: state.masterUploadHistory.batchStatus });
    const list = $('#masterUploadHistoryList');
    list.innerHTML = '<div class="muted">Loading upload history...</div>';
    const data = await api(`/api/master-catalogue/upload-history?${query}`);
    if (!data.items?.length) {
      list.innerHTML = '<div class="muted">No Part Master uploads have been recorded yet.</div>';
      return;
    }
    list.innerHTML = data.items.map((item) => `<article class="master-upload-history-item">
      <div class="master-upload-history-item-main"><strong>${escapeHtml(item.fileName || 'Part Master upload')}</strong><span>${escapeHtml(new Date(item.createdAt).toLocaleString())} · ${escapeHtml(item.uploadedBy || 'Unknown user')} · ${escapeHtml(item.mode || '')}</span><code>${escapeHtml(item.uploadId)}</code></div>
      <div class="master-upload-history-counts"><span>Uploaded <b>${wholeNumber(item.totalRows)}</b></span><span>Inserted <b>${wholeNumber(item.insertedRows)}</b></span><span>Updated <b>${wholeNumber(item.updatedRows)}</b></span><button type="button" class="master-upload-count-link" data-upload-id="${escapeHtml(item.uploadId)}" data-upload-status="SKIPPED">Skipped <b>${wholeNumber(item.skippedRows)}</b></button><button type="button" class="master-upload-count-link" data-upload-id="${escapeHtml(item.uploadId)}" data-upload-status="FAILED">Failed <b>${wholeNumber(item.failedRows)}</b></button><button type="button" class="master-upload-count-link" data-upload-id="${escapeHtml(item.uploadId)}" data-upload-status="DUPLICATE">Duplicates <b>${wholeNumber(item.duplicateRows)}</b></button></div>
      <button type="button" class="btn light master-upload-open" data-upload-id="${escapeHtml(item.uploadId)}" data-upload-status="">Open rows</button>
    </article>`).join('');
    $('#masterUploadHistoryPageInfo').textContent = `Page ${data.page} · ${wholeNumber(data.total)} upload(s)`;
    $('#masterUploadHistoryPrevBtn').disabled = data.page <= 1;
    $('#masterUploadHistoryNextBtn').disabled = data.page * data.limit >= data.total;
  }

  async function openMasterUploadRows(uploadId, status = '', page = 1) {
    const history = state.masterUploadHistory;
    history.uploadId = String(uploadId || '');
    history.status = String(status || '').toUpperCase();
    history.page = Math.max(1, Number(page) || 1);
    const card = $('#masterUploadDetailCard');
    card.hidden = false;
    const query = new URLSearchParams({ page: String(history.page), limit: String(history.limit), status: history.status, search: history.search });
    const data = await api(`/api/master-catalogue/upload-history/${encodeURIComponent(history.uploadId)}/rows?${query}`);
    const batch = data.batch || {};
    $('#masterUploadDetailTitle').textContent = `${batch.fileName || 'Part Master upload'} · ${batch.mode || ''}`;
    $('#masterUploadDetailSummary').textContent = `${wholeNumber(batch.totalRows)} uploaded · ${wholeNumber(batch.insertedRows)} inserted · ${wholeNumber(batch.updatedRows)} updated · ${wholeNumber(batch.skippedRows)} skipped · ${wholeNumber(batch.failedRows)} failed · ${wholeNumber(batch.duplicateRows)} duplicates`;
    $$('.master-upload-status-tabs [data-upload-row-status]').forEach((button) => button.classList.toggle('active', button.dataset.uploadRowStatus === history.status));
    const amount = (value) => value === null || value === undefined || value === '' ? '—' : Number(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    $('#masterUploadRows').innerHTML = data.rows.length ? data.rows.map((row) => {
      const uploaded = row.uploadedValues || {}; const existing = row.existingValues || {};
      const valueText = value => `${amount(value.mrp)} / ${amount(value.dlc)} / ${amount(value.moq)}`;
      return `<tr><td>${wholeNumber(row.excelRowNumber)}</td><td>${escapeHtml(row.partNumber || '—')}</td><td>${escapeHtml(row.description || '—')}</td><td>${valueText(uploaded)}</td><td>${valueText(existing)}</td><td><span class="master-upload-status ${escapeHtml(String(row.status || '').toLowerCase())}">${escapeHtml(row.status || '')}</span></td><td>${escapeHtml(row.reason || '')}</td></tr>`;
    }).join('') : '<tr><td colspan="7" class="muted">No rows match this status or search.</td></tr>';
    $('#masterUploadRowPageInfo').textContent = `Page ${data.page} of ${Math.max(data.totalPages, 1)} · ${wholeNumber(data.total)} row(s)`;
    $('#masterUploadRowsPrevBtn').disabled = data.page <= 1;
    $('#masterUploadRowsNextBtn').disabled = data.page >= data.totalPages;
    $('#downloadMasterUploadStatusBtn').textContent = history.status === 'SKIPPED' ? 'Download Skipped Parts' : history.status === 'FAILED' ? 'Download Failed Records' : history.status === 'UPDATED' ? 'Download Updated Parts' : history.status === 'DUPLICATE' ? 'Download Duplicate Records' : 'Download Current Filter';
  }

  function downloadMasterUploadRows(status = '', template = false, format = 'xlsx') {
    const uploadId = state.masterUploadHistory.uploadId;
    if (!uploadId) return toast('Select an upload first', 'error');
    const suffix = status ? status.toLowerCase() : 'complete';
    const params = new URLSearchParams();
    if (status) params.set('status', status);
    if (template) params.set('template', '1');
    if (format === 'csv') params.set('format', 'csv');
    if (state.masterUploadHistory.search) params.set('search', state.masterUploadHistory.search);
    if (state.masterUploadHistory.from) params.set('from', state.masterUploadHistory.from);
    if (state.masterUploadHistory.to) params.set('to', state.masterUploadHistory.to);
    const query = params.toString() ? `?${params}` : '';
    return downloadGet(`/api/master-catalogue/upload-history/${encodeURIComponent(uploadId)}/download${query}`, `Part_Master_Upload_${template ? 'skipped_template' : suffix}.${format === 'csv' ? 'csv' : 'xlsx'}`);
  }

  async function loadMasterPriceHistory(page = 1) {
    const history = state.masterPriceHistory;
    history.page = Math.max(1, Number(page) || 1);
    const query = new URLSearchParams({ page: String(history.page), limit: String(history.limit), search: history.search, from: history.from, to: history.to });
    const body = $('#masterPriceHistoryRows');
    body.innerHTML = '<tr><td colspan="8" class="muted">Loading price change history...</td></tr>';
    const data = await api(`/api/master-catalogue/price-history?${query}`);
    const amount = value => value === null || value === undefined ? '—' : money2(value);
    body.innerHTML = data.rows?.length ? data.rows.map((row) => `<tr><td>${escapeHtml(row.partNumber || '')}</td><td>${escapeHtml(amount(row.oldMrp))}</td><td>${escapeHtml(amount(row.newMrp))}</td><td>${escapeHtml(amount(row.oldDlc))}</td><td>${escapeHtml(amount(row.newDlc))}</td><td>${escapeHtml(row.changedBy || '')}</td><td>${row.changedAt ? escapeHtml(new Date(row.changedAt).toLocaleString()) : '—'}</td><td>${escapeHtml(row.sourceFileName || '')}<small class="muted">${escapeHtml(row.uploadId || '')}</small></td></tr>`).join('') : '<tr><td colspan="8" class="muted">No price changes match these filters.</td></tr>';
    $('#masterPriceHistoryPageInfo').textContent = `Page ${data.page} of ${Math.max(data.totalPages, 1)} · ${wholeNumber(data.total)} change(s)`;
    $('#masterPriceHistoryPrevBtn').disabled = data.page <= 1;
    $('#masterPriceHistoryNextBtn').disabled = data.page >= data.totalPages;
  }

  function downloadMasterPriceHistory(format) {
    const history = state.masterPriceHistory;
    const query = new URLSearchParams({ format, search: history.search, from: history.from, to: history.to });
    return downloadGet(`/api/master-catalogue/price-history/download?${query}`, `Part_Master_Price_Change_History.${format === 'csv' ? 'csv' : 'xlsx'}`, { timeoutMs: 300000 });
  }

  function normalizeAuditWorkflowStatus(value) {
    const status = String(value || '').trim().toUpperCase();
    if (status === 'CLOSED') return 'COMPLETED';
    if (['COMPLETED', 'DRAFT', 'ACTIVE', 'PAUSED', 'LOCKED', 'ARCHIVED', 'IN_PROGRESS'].includes(status)) return status;
    return 'NONE';
  }

  function auditPriceRefreshTarget() {
    const dealerCode = cleanDealerCode($('#auditPriceDealerSelect')?.value || '');
    const dealer = dealerCode && dealerCode !== 'ALL' ? dealerByCode(dealerCode) : null;
    const auditId = String(dealer?.currentAuditId || '').trim();
    const status = String(dealer?.auditStatus || dealer?.status || '').trim().toUpperCase();
    const ongoing = Boolean(auditId && dealer?.active !== false && ['IN_PROGRESS', 'ACTIVE'].includes(status));
    return { dealerCode, dealer, auditId, ongoing };
  }

  function setAuditPriceRefreshMessage(message = '', variant = '') {
    const node = $('#auditPriceRefreshMessage');
    if (!node) return;
    node.hidden = !message;
    node.className = `form-message ${variant}`.trim();
    node.textContent = message;
  }

  function updateAuditPriceRefreshUi() {
    const select = $('#auditPriceDealerSelect');
    if (!select) return;
    const target = auditPriceRefreshTarget();
    const busy = state.auditPriceRefreshInFlight || state.auditPriceScopeLoading;
    select.disabled = Boolean(busy || !isAdminUser());
    syncDealerSelectDisplay(select);
    $('#auditPriceCurrentAudit').value = target.auditId || '';
    $('#auditPriceAuditStatus').value = target.dealer ? (target.ongoing ? 'In Progress' : (target.auditId ? 'Not ongoing' : 'No current audit')) : '';
    const button = $('#refreshAuditPricesBtn');
    button.disabled = Boolean(!isAdminUser() || busy || state.catalogueUploadInFlight || !target.ongoing);
    button.textContent = state.auditPriceRefreshInFlight ? 'Refreshing MRP / DLC...' : 'Refresh MRP / DLC from Master';
    $('#auditPriceRefreshForm').setAttribute('aria-busy', String(Boolean(busy)));
    setText('auditPriceRefreshHint', state.auditPriceScopeLoading ? 'Checking current audit...' : state.catalogueUploadInFlight
      ? 'Wait for the catalogue upload to finish before refreshing audit prices.'
      : !target.dealer ? 'Select one dealer with an ongoing audit.'
        : !target.ongoing ? 'This dealer has no ongoing current audit. Prices cannot be refreshed.'
          : `Refresh applies only to ${formatDealerDisplay(target.dealer)}, audit ${target.auditId}.`);
  }

  function renderAuditPriceDealers() {
    const select = $('#auditPriceDealerSelect');
    if (!select) return;
    const selected = cleanDealerCode(select.value || '');
    select.innerHTML = '<option value="">Select Dealer</option>' + state.dealers.filter((dealer) => !isTestDealer(dealer)).map((dealer) => (
      `<option value="${escapeHtml(dealer.dealerCode)}">${escapeHtml(formatDealerDisplay(dealer))}</option>`
    )).join('');
    select.value = Array.from(select.options).some((option) => option.value === selected) ? selected : '';
    updateAuditPriceRefreshUi();
  }

  async function loadAuditPriceRefreshScope() {
    if (!isAdminUser() || state.auditPriceScopeLoading) return;
    state.auditPriceScopeLoading = true;
    updateAuditPriceRefreshUi();
    try {
      await loadDealers({ force: true });
    } catch (error) {
      setAuditPriceRefreshMessage(`Could not check the current audit: ${error.message}`, 'error');
      throw error;
    } finally {
      state.auditPriceScopeLoading = false;
      updateAuditPriceRefreshUi();
    }
  }

  function refreshViewsAfterAuditPriceRefresh() {
    state.partMasterLookupCache.clear();
    queueRealtimeReportRefresh('manual audit price refresh');
    queueDashboardRefresh(400);
    if ($('#scan')?.classList.contains('active')) queueScanRefresh(400);
  }

  async function refreshAuditPricesFromMaster() {
    if (state.auditPriceRefreshInFlight || state.auditPriceScopeLoading || state.catalogueUploadInFlight) return;
    try {
      if (!isAdminUser()) throw new Error('Only administrators can refresh audit prices.');
      const target = auditPriceRefreshTarget();
      if (!target.dealer || !target.ongoing) throw new Error('Select one dealer with an ongoing current audit.');
      const updateFor = $('input[name="updateFor"]:checked')?.value || 'all';
      const partNumbers = updateFor === 'selected' ? Array.from(state.partMasterSelected) : null;
      if (updateFor === 'selected' && !partNumbers.length) throw new Error('Select one or more parts from the current Part List first.');
      const uploadFile = $('#auditPriceUploadFile')?.files?.[0];
      const source = $('input[name="priceSource"]:checked')?.value || 'master';
      if (source === 'upload' && !uploadFile) throw new Error('Choose a price file to upload.');
      if (!window.confirm(`Refresh saved MRP and DLC for ${updateFor === 'selected' ? `${partNumbers.length} selected part(s)` : 'all matched parts'} in ${formatDealerDisplay(target.dealer)}?\n\nAudit: ${target.auditId}\n\nMatched scans in this audit will use the latest master prices and their valuation totals will change. Continue?`)) return;
      state.auditPriceRefreshInFlight = true;
      updateAuditPriceRefreshUi();
      setAuditPriceRefreshMessage(`Refreshing MRP and DLC for audit ${target.auditId}...`);
      if (source === 'upload') {
        const uploadBody = new FormData(); uploadBody.append('file', uploadFile); uploadBody.set('mode', 'price-only');
        await api('/api/master-catalogue/upload', { method: 'POST', body: uploadBody });
      }
      const data = await api('/api/master-catalogue/refresh-audit-prices', {
        method: 'POST',
        body: { dealerCode: target.dealerCode, auditId: target.auditId, ...(partNumbers ? { partNumbers } : {}) }
      });
      if (!data.success) throw new Error(data.message || 'Audit prices could not be refreshed.');
      refreshViewsAfterAuditPriceRefresh();
      setAuditPriceRefreshMessage(`${data.message || 'Audit prices refreshed.'} Audit: ${target.auditId}. Updated scans: ${wholeNumber(data.updatedScanCount || 0)}. Matched parts: ${wholeNumber(data.matchedPartCount || 0)}.`, 'success');
      toast('Audit MRP and DLC refreshed from master', 'success');
    } catch (error) {
      setAuditPriceRefreshMessage(error.message || 'Audit prices could not be refreshed.', 'error');
      toast(error.message || 'Audit prices could not be refreshed.', 'error');
    } finally {
      state.auditPriceRefreshInFlight = false;
      updateAuditPriceRefreshUi();
    }
  }

  async function editPartEntry(partNumber) {
    const part = state.masterSearchRows.find((row) => String(row.partNumber || row.partNo) === String(partNumber));
    if (!part) return toast('That part is not on the current page. Search for it again.', 'error');
    setPartEntryMode('edit', part);
  }

  async function deletePartEntry(partNumber) {
    if (!isAdminUser()) return toast('Only administrators can remove master parts.', 'error');
    if (!window.confirm(`Remove ${partNumber} from the active Part Master list? Existing audit and inventory history will be preserved.`)) return;
    try {
      await api(`/api/master-catalogue/part/${encodeURIComponent(partNumber)}`, { method: 'DELETE' });
      state.partMasterSelected.delete(String(partNumber));
      await loadParts(state.masterSearch.page || 1);
      await loadPartSearchFilters();
      toast('Part removed from active master list', 'success');
    } catch (error) { toast(error.message || 'Could not remove part.', 'error'); }
  }

  function renderDealerMaster() {
    renderAuditPriceDealers();
    const auditors = auditAssignableUsers();
    const modalAuditorSelect = $('#dealerModalAuditUser');
    if (modalAuditorSelect) {
      const selected = modalAuditorSelect.value;
      modalAuditorSelect.innerHTML = '<option value="">No audit user</option>' + auditors.map((user) =>
        `<option value="${escapeHtml(user.id || user._id || '')}">${escapeHtml(auditUserLabel(user))}</option>`
      ).join('');
      modalAuditorSelect.value = selected;
    }
    const uniqueOptions = (values) => Array.from(new Set(values.map((value) => String(value || '').trim()).filter(Boolean)))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const refreshFilterOptions = (selector, values) => {
      const select = $(selector);
      if (!select) return;
      const current = select.value;
      select.innerHTML = '<option value="">All</option>' + values.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join('');
      if (values.includes(current)) select.value = current;
    };
    refreshFilterOptions('#dealerFilterBrand', uniqueOptions(state.dealers.map((dealer) => dealer.brand)));
    refreshFilterOptions('#dealerFilterLocation', uniqueOptions(state.dealers.map((dealer) => dealer.location)));
    refreshFilterOptions('#dealerFilterAuditUser', uniqueOptions(state.dealers.map((dealer) => auditUserDisplay(dealer))));

    const selectedCodes = state.dealerMasterSelected;
    const query = String($('#dealerFilterSearch')?.value || '').trim().toLowerCase();
    const brandFilter = $('#dealerFilterBrand')?.value || '';
    const locationFilter = $('#dealerFilterLocation')?.value || '';
    const auditUserFilter = $('#dealerFilterAuditUser')?.value || '';
    const statusFilter = $('#dealerFilterStatus')?.value || '';
    const statusOf = (dealer) => {
      const raw = normalizeAuditWorkflowStatus(dealer.auditStatus || dealer.status || 'NONE');
      if (!dealer.currentAuditId) return dealer.active === false ? 'INACTIVE' : raw === 'COMPLETED' ? 'COMPLETED' : 'NOT_STARTED';
      if (raw === 'NONE') return 'NOT_STARTED';
      return raw;
    };
    let filtered = state.dealers.filter((dealer) => {
      const haystack = [dealer.dealerCode, dealer.dealerName, dealer.location].join(' ').toLowerCase();
      return (!query || haystack.includes(query))
        && (!brandFilter || String(dealer.brand || '') === brandFilter)
        && (!locationFilter || String(dealer.location || '') === locationFilter)
        && (!auditUserFilter || auditUserDisplay(dealer) === auditUserFilter)
        && (!statusFilter || statusOf(dealer) === statusFilter);
    });
    const { key, direction } = state.dealerMasterSort;
    filtered.sort((a, b) => {
      const left = key === 'auditStatus' ? statusOf(a) : key === 'auditorName' ? auditUserDisplay(a) : a[key];
      const right = key === 'auditStatus' ? statusOf(b) : key === 'auditorName' ? auditUserDisplay(b) : b[key];
      const compare = key === 'createdAt'
        ? new Date(left || 0).getTime() - new Date(right || 0).getTime()
        : String(left || '').localeCompare(String(right || ''), undefined, { numeric: true, sensitivity: 'base' });
      return direction === 'asc' ? compare : -compare;
    });
    const pageSize = 10;
    const total = filtered.length;
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    state.dealerMasterPage = Math.min(state.dealerMasterPage, pageCount);
    const start = total ? (state.dealerMasterPage - 1) * pageSize : 0;
    const pageRows = filtered.slice(start, start + pageSize);
    $('#dealerMasterRows').innerHTML = pageRows.length ? pageRows.map((dealer, index) => {
      const code = String(dealer.dealerCode || '');
      const status = statusOf(dealer);
      const normalized = status;
      const statusInfo = {
        ACTIVE: ['Active', 'active'], IN_PROGRESS: ['In Progress', 'in-progress'], COMPLETED: ['Completed', 'completed'],
        PAUSED: ['Paused', 'paused'], LOCKED: ['Locked', 'locked'], NOT_STARTED: ['Not Started', 'not-started'], INACTIVE: ['Inactive', 'inactive']
      }[normalized] || [normalized.replace(/_/g, ' '), 'not-started'];
      const createdDate = dealer.createdAt ? new Date(dealer.createdAt) : null;
      const created = createdDate && !Number.isNaN(createdDate.getTime())
        ? `${String(createdDate.getDate()).padStart(2, '0')}-${String(createdDate.getMonth() + 1).padStart(2, '0')}-${createdDate.getFullYear()}`
        : '-';
      return `<tr class="${selectedCodes.has(code) ? 'dealer-row-selected' : ''}">
        <td><input class="dealer-row-select" type="checkbox" data-code="${escapeHtml(code)}" aria-label="Select ${escapeHtml(dealer.dealerName || code)}" ${selectedCodes.has(code) ? 'checked' : ''}></td>
        <td>${start + index + 1}</td><td>${escapeHtml(code)}</td><td>${escapeHtml(dealer.dealerName || '-')}</td>
        <td>${escapeHtml(dealer.brand || '-')}</td><td>${escapeHtml(dealer.location || '-')}</td>
        <td>${escapeHtml(auditUserDisplay(dealer) || '-')}</td><td><span class="dealer-status-badge ${statusInfo[1]}">${statusInfo[0]}</span></td>
        <td>${escapeHtml(created)}</td><td class="dealer-row-actions">
          <button class="dealer-icon-btn edit dealer-row-edit" type="button" data-code="${escapeHtml(code)}" aria-label="Edit dealer ${escapeHtml(code)}">✎</button>
          <button class="dealer-icon-btn delete dealer-row-delete" type="button" data-code="${escapeHtml(code)}" data-name="${escapeHtml(dealer.dealerName || code)}" aria-label="${status === 'COMPLETED' || normalizeUiRole(state.user?.role) === 'super_admin' ? `Open permanent cleanup for dealer ${escapeHtml(code)}` : `Deactivate dealer ${escapeHtml(code)}`}" title="${status === 'COMPLETED' || normalizeUiRole(state.user?.role) === 'super_admin' ? 'Open permanent cleanup' : 'Deactivate dealer'}">🗑</button>
          <select class="dealer-audit-action" data-code="${escapeHtml(code)}" data-audit-id="${escapeHtml(dealer.currentAuditId || '')}" aria-label="Audit actions for ${escapeHtml(code)}">
            <option value="">Audit Actions</option><option value="start">Start New Audit</option>
            ${['ACTIVE', 'IN_PROGRESS'].includes(status) && dealer.currentAuditId ? '<option value="complete">Complete Current Audit</option><option value="lock">Lock Current Audit</option>' : ''}
            ${status === 'COMPLETED' && dealer.currentAuditId ? '<option value="reopen">Reopen Historical Audit</option>' : ''}
          </select>
        </td></tr>`;
    }).join('') : '<tr><td colspan="10" class="muted">No dealers match these filters.</td></tr>';
    $('#dealerListCount').textContent = `Total Dealers: ${state.dealers.length}`;
    const range = total ? `${start + 1} - ${Math.min(start + pageSize, total)} of ${total}` : `0 - 0 of 0`;
    $('#dealerListRange').textContent = range;
    $('#dealerPaginationCount').textContent = range;
    const pageButtons = $('#dealerPageButtons');
    pageButtons.innerHTML = Array.from({ length: pageCount }, (_, index) => {
      const page = index + 1;
      return `<button class="dealer-page-btn ${page === state.dealerMasterPage ? 'active' : ''}" type="button" data-page="${page}" aria-current="${page === state.dealerMasterPage ? 'page' : 'false'}">${page}</button>`;
    }).join('');
    $('#dealerPrevPage').disabled = state.dealerMasterPage <= 1;
    $('#dealerNextPage').disabled = state.dealerMasterPage >= pageCount;
    $('#dealerSelectVisible').checked = pageRows.length > 0 && pageRows.every((dealer) => selectedCodes.has(String(dealer.dealerCode || '')));
    $('#dealerSelectVisible').indeterminate = pageRows.some((dealer) => selectedCodes.has(String(dealer.dealerCode || ''))) && !$('#dealerSelectVisible').checked;
  }

  function editDealerMaster(dealerCode) {
    const dealer = dealerByCode(dealerCode);
    if (!dealer) return toast('Dealer not found', 'error');
    const form = $('#dealerModalForm');
    form.reset();
    $('#dealerModalMessage').hidden = true;
    $('#dealerModalMessage').textContent = '';
    $('[name="mode"]', form).value = 'edit';
    $('[name="dealerCode"]', form).value = dealer.dealerCode || '';
    $('[name="dealerCode"]', form).readOnly = false;
    form.dataset.originalDealerCode = cleanDealerCode(dealer.dealerCode || '');
    $('[name="dealerName"]', form).value = dealer.dealerName || '';
    $('[name="brand"]', form).value = dealer.brand || '';
    $('[name="location"]', form).value = dealer.location || '';
    $('#dealerModalAuditUser').value = dealer.auditUserId || '';
    $('[name="active"]', form).value = dealer.active === false ? 'false' : 'true';
    $('#dealerModalTitle').textContent = 'Edit Dealer';
    $('button[type="submit"]', form).textContent = 'Update Dealer';
    $('#dealerModal').classList.remove('hidden');
    $('[name="dealerName"]', form).focus();
  }

  function openAddDealerModal() {
    const form = $('#dealerModalForm');
    form.reset();
    $('#dealerModalMessage').hidden = true;
    $('#dealerModalMessage').textContent = '';
    $('[name="mode"]', form).value = 'add';
    delete form.dataset.originalDealerCode;
    $('[name="dealerCode"]', form).readOnly = false;
    $('[name="active"]', form).value = 'true';
    $('#dealerModalTitle').textContent = 'Add New Dealer';
    $('button[type="submit"]', form).textContent = 'Save Dealer';
    $('#dealerModal').classList.remove('hidden');
    $('[name="dealerCode"]', form).focus();
  }

  function closeDealerModal() {
    $('#dealerModal').classList.add('hidden');
    $('#dealerModalForm').reset();
  }

  async function deleteDealerMaster(dealerCode, dealerName = '') {
    const code = cleanDealerCode(dealerCode);
    if (!code) return toast('Dealer code is required', 'error');
    const label = dealerName ? `${dealerName} (${code})` : code;
    const dealer = dealerByCode(code);
    const auditStatus = normalizeAuditWorkflowStatus(dealer?.auditStatus || dealer?.status || 'NONE');
    if (normalizeUiRole(state.user?.role) === 'super_admin') {
      const adminDeleteTab = $('.master-tab[data-master-tab="adminDeleteMasterTab"]');
      if (!adminDeleteTab || adminDeleteTab.classList.contains('hidden')) throw new Error('Admin Delete Manager is unavailable for this account.');
      adminDeleteTab.click();
      await selectPermanentCleanupDealerByCode(code);
      await executePermanentCleanup('DELETE_DEALER');
      return;
    }
    if (auditStatus === 'COMPLETED') {
      throw new Error('Only a Super Admin can permanently delete a completed dealer and its data.');
    }
    if (!window.confirm(`Deactivate ${label}? Historical audits and inventory will be retained.`)) return;
    const data = await api(`/api/master/dealers/${encodeURIComponent(code)}`, { method: 'DELETE', body: {} });
    toast(data.message || 'Dealer deactivated');
    await loadDealers({ force: true });
  }

  async function startNewAuditForDealer(dealerCode) {
    const code = cleanDealerCode(dealerCode);
    const dealer = dealerByCode(code);
    if (!code || !dealer) throw new Error('Select a valid dealer first.');
    const auditName = window.prompt(`Audit name for ${formatDealerDisplay(dealer)}:`, `${code} Audit`);
    if (auditName === null) return;
    try {
      const data = await api('/api/audit', {
        method: 'POST',
        body: {
          dealerCode: code,
          dealerName: dealer.dealerName || code,
          brand: dealer.brand || '',
          location: dealer.location || '',
          auditName: auditName.trim() || `${code} Audit`,
          auditStatus: 'ACTIVE',
          auditStartDate: new Date().toISOString()
        }
      });
      setActiveDealerId(code);
      state.activeAudit = data.activeAudit || data.audit;
      setDealerSelectValue($('#dashboardDealerSelect'), code);
      state.reportCache.clear();
      await loadDealers({ force: true });
      await loadActiveAudit({ dealerCode: code, silent: true });
      await loadDashboard({ force: true });
      toast(`Started ${state.activeAudit?.auditId || 'new audit'} for ${code}`, 'success');
    } catch (error) {
      if (error.data?.code !== 'ACTIVE_AUDIT_EXISTS') throw error;
      const current = error.data.activeAudit || {};
      const choice = window.prompt(
        `Active audit already exists: ${current.auditId || ''}\nType OPEN to open it or COMPLETE to complete it.`,
        'OPEN'
      );
      if (String(choice || '').trim().toUpperCase() === 'OPEN') {
        state.dashboardDealerCode = code;
        setDealerSelectValue($('#dashboardDealerSelect'), code);
        await loadActiveAudit({ dealerCode: code, silent: true });
        await loadDashboard({ force: true });
      } else if (String(choice || '').trim().toUpperCase() === 'COMPLETE') {
        await handleAuditComplete(current.auditId, code);
        toast('Start the new audit after the current audit is completed.');
      }
    }
  }

  async function handleAuditComplete(auditId, dealerCode) {
    if (!auditId || !dealerCode) {
      toast('Audit ID and Dealer Code are required', 'error');
      return;
    }

    // Show remark dialog
    const remark = window.prompt('Please enter the reason for marking this audit as complete:', '');
    if (remark === null) return; // User cancelled

    if (!window.confirm('Once you mark this audit as COMPLETED, no scanning will be allowed. You sure?')) return;

    try {
      const path = `/api/audit/${encodeURIComponent(auditId)}/status/complete`;
      let data;
      try {
        data = await api(path, { method: 'POST', body: { dealerCode, remark: remark || '' } });
      } catch (error) {
        if (error.data?.code !== 'AUDIT_COMPLETION_PENDING_ITEMS') throw error;
        const blockers = error.data.blockers || {};
        const warning = `Pending items for this audit:\nOffline pending: ${blockers.pendingOfflineSync || 0}\nOffline failed: ${blockers.failedOfflineSync || 0}\nServer sync pending: ${blockers.pendingServerSync || 0}\n\nComplete anyway?`;
        if (!window.confirm(warning)) return;
        data = await api(path, { method: 'POST', body: { dealerCode, remark: remark || '', confirmPending: true } });
      }

      // Show completion popup
      alert('✓ Audit marked as COMPLETED successfully.\n\nNo further changes can be made to this audit unless it is reopened by an admin.');

      toast('Audit marked as completed', 'success');
      await loadActiveAudit({ silent: true, allowMissing: true });
      // The Dealer Master list is normally cached for one minute. Completion
      // changes its status immediately, so bypass that cache before rendering.
      await loadDealers({ force: true });
      if ($('#dashboard')?.classList.contains('active')) await loadDashboard({ force: true });
    } catch (error) {
      toast(`Failed to complete audit: ${error.message}`, 'error');
    }
  }

  async function handleAuditReopen(auditId, dealerCode) {
    if (!auditId || !dealerCode) {
      toast('Audit ID and Dealer Code are required', 'error');
      return;
    }

    // Show remark dialog
    const remark = window.prompt('Please enter the reason for reopening this audit:', '');
    if (remark === null) return; // User cancelled

    if (!window.confirm('Reopen this completed audit? Only admins can do this.')) return;

    try {
      const data = await api(`/api/audit/${encodeURIComponent(auditId)}/status/reopen`, {
        method: 'POST',
        body: { dealerCode, remark: remark || '' }
      });

      alert('✓ Audit reopened successfully.\n\nScanning is now allowed for this audit.');

      toast('Audit reopened', 'success');
      if (data.activeAudit) {
        state.activeAudit = data.activeAudit;
        updateActiveAuditUi();
      } else {
        await loadActiveAudit({ silent: true, allowMissing: true });
      }
      await loadDealers();
    } catch (error) {
      toast(`Failed to reopen audit: ${error.message}`, 'error');
    }
  }

  async function handleAuditLock(auditId, dealerCode) {
    if (!auditId || !dealerCode) throw new Error('Audit ID and Dealer Code are required');
    if (!window.confirm(`Lock audit ${auditId} for dealer ${dealerCode}? Normal changes will be blocked.`)) return;
    await api(`/api/audit/${encodeURIComponent(auditId)}/status`, {
      method: 'POST',
      body: { dealerCode, status: 'LOCKED', remark: 'Locked after final review' }
    });
    toast('Audit locked', 'success');
    await loadDealers({ force: true });
    await loadActiveAudit({ dealerCode, silent: true, allowMissing: true });
  }

  let binMasterLoadVersion = 0;
  async function loadBins(options = {}) {
    const dealerCode = cleanDealerCode($('#binManagementDealer')?.value || currentDealerCode());
    const search = ($('#binManagementSearch')?.value || '').trim();
    const category = String($('#binManagementCategory')?.value || '').trim();
    const statusFilter = String($('#binManagementFilterStatus')?.value || '').trim();
    const pageSize = Math.max(25, Math.min(100, Number($('#binMasterPageSize')?.value || 25)));
    if (options.page !== undefined) state.binMasterPage = Math.max(1, Number(options.page) || 1);
    const loadVersion = ++binMasterLoadVersion;
    const status = $('#binManagementStatus');
    if (!dealerCode) {
      state.binMasterRows = [];
      state.binMasterTotal = 0;
      if ($('#binMasterRows')) $('#binMasterRows').innerHTML = '<tr><td colspan="8" class="muted">Select dealer to view BIN locations</td></tr>';
      if (status) {
        status.className = 'form-message';
        status.textContent = 'Select dealer to manage BIN locations.';
      }
      return [];
    }
    if (status) {
      status.className = 'form-message';
      status.textContent = 'Loading BIN locations...';
    }
    const query = new URLSearchParams({ dealerCode });
    if (search) query.set('q', search);
    if (category) query.set('category', category);
    if (statusFilter) query.set('status', statusFilter);
    query.set('page', String(state.binMasterPage));
    query.set('limit', String(pageSize));
    const data = await api(`/api/bin-master?${query.toString()}`);
    if (loadVersion !== binMasterLoadVersion || dealerCode !== cleanDealerCode($('#binManagementDealer')?.value || currentDealerCode())) return [];
    const bins = data.bins || [];
    state.binMasterRows = bins;
    state.binMasterPage = Number(data.page || state.binMasterPage);
    state.binMasterTotal = Number(data.total ?? data.count ?? bins.length);
    state.binMasterTotalPages = Math.max(1, Number(data.totalPages || Math.ceil(state.binMasterTotal / pageSize) || 1));
    const categorySelect = $('#binManagementCategory');
    if (categorySelect) {
      const selectedCategory = categorySelect.value;
      const categories = Array.from(new Set([...(data.categories || []), ...bins.map((bin) => String(bin.category || '').trim()).filter(Boolean), ...(selectedCategory ? [selectedCategory] : [])]))
        .sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' }));
      categorySelect.innerHTML = '<option value="">All Categories</option>' + categories.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join('');
      categorySelect.value = selectedCategory;
    }
    const offset = (state.binMasterPage - 1) * pageSize;
    $('#binMasterRows').innerHTML = bins.map((bin, index) => {
      const id = String(bin.id || bin._id || '');
      const selected = state.binMasterSelectedBins.has(id);
      return `
      <tr>
        <td><input class="bin-management-check" type="checkbox" value="${escapeHtml(id)}" data-bin="${escapeHtml(bin.binCode)}" ${selected ? 'checked' : ''}></td>
        <td>${offset + index + 1}</td>
        <td>${escapeHtml(bin.binCode)}</td>
        <td>${escapeHtml(bin.dealerCode)}</td>
        <td>${escapeHtml(bin.category)}</td>
        <td><span class="bin-status ${bin.active !== false ? 'active' : 'inactive'}">${bin.active !== false ? 'Active' : 'Inactive'}</span></td>
        <td>${escapeHtml(String(Number(bin.availableQty || 0)))}</td>
        <td><div class="row-actions"><button class="btn light small print-bin-label-btn" type="button" data-id="${escapeHtml(id)}" data-bin="${escapeHtml(bin.binCode)}">Print Label</button><button class="btn light small edit-bin-btn admin-only" type="button" data-id="${escapeHtml(id)}">Edit</button><button class="btn light small toggle-bin-active-btn admin-only" type="button" data-id="${escapeHtml(id)}">${bin.active !== false ? 'Deactivate' : 'Activate'}</button><button class="btn danger-soft small delete-bin-btn admin-only" type="button" data-id="${escapeHtml(id)}" data-bin="${escapeHtml(bin.binCode)}">Delete</button></div></td>
      </tr>
    `;
    }).join('') || '<tr><td colspan="8" class="muted">No BIN locations found for selected dealer</td></tr>';
    const pageInfo = $('#binMasterPageInfo');
    if (pageInfo) pageInfo.textContent = state.binMasterTotal
      ? `Showing ${offset + 1}–${Math.min(offset + bins.length, state.binMasterTotal)} of ${state.binMasterTotal} bins`
      : 'Showing 0 bins';
    const pageButtons = $('#binMasterPageButtons');
    if (pageButtons) pageButtons.textContent = `${state.binMasterPage} / ${state.binMasterTotalPages}`;
    if ($('#binMasterPrevPageBtn')) $('#binMasterPrevPageBtn').disabled = state.binMasterPage <= 1;
    if ($('#binMasterNextPageBtn')) $('#binMasterNextPageBtn').disabled = state.binMasterPage >= state.binMasterTotalPages;
    if ($('#selectAllBins')) $('#selectAllBins').checked = bins.length > 0 && bins.every((bin) => state.binMasterSelectedBins.has(String(bin.id || bin._id || '')));
    if (status) {
      status.className = 'form-message';
      status.textContent = `${state.binMasterTotal} BIN locations for ${dealerCode}`;
    }
    return bins;
  }

  function selectedBinIds() {
    return Array.from(state.binMasterSelectedBins.keys());
  }

  function findBinRow(id) {
    return state.binMasterRows.find((bin) => String(bin.id || bin._id) === String(id));
  }

  function confirmBinDelete(message) {
    return window.confirm(`${message}\n\nAre you sure?\nThis action cannot be undone.`);
  }

  function binDeleteToast(data = {}, fallbackCount = 0) {
    const archivedCount = Number(data.archivedCount || 0);
    const physicalDeletedCount = Number(data.physicalDeletedCount || 0);
    const deletedCount = Number(data.deletedCount || fallbackCount || 0);
    if (archivedCount) {
      return `Removed ${deletedCount} BIN location(s): ${physicalDeletedCount} deleted, ${archivedCount} archived with historical records retained.`;
    }
    return `Deleted ${deletedCount} BIN record(s).`;
  }

  async function deleteSingleBin(binId) {
    const dealerCode = cleanDealerCode($('#binManagementDealer')?.value || currentDealerCode());
    const bin = findBinRow(binId) || {};
    const binCode = bin.binCode || '';
    if (!dealerCode) throw new Error('Select dealer first');
    if (!binId) throw new Error('Select BIN first');
    if (!confirmBinDelete(`Delete BIN ${binCode} for dealer ${dealerCode}?`)) return;
    const data = await api(`/api/bin-master/${encodeURIComponent(binId)}`, { method: 'DELETE' });
    toast(binDeleteToast(data));
    state.binMasterSelectedBins.delete(String(binId));
    await loadBins();
  }

  async function deleteSelectedBins() {
    const dealerCode = cleanDealerCode($('#binManagementDealer')?.value || currentDealerCode());
    const binIds = selectedBinIds();
    if (!dealerCode) throw new Error('Select dealer first');
    if (!binIds.length) throw new Error('Select at least one BIN');
    if (!confirmBinDelete(`Delete ${binIds.length} selected BIN location(s) for dealer ${dealerCode}?`)) return;
    const result = await api('/api/bin-master/delete-selected', { method: 'POST', body: { dealerCode, binIds } });
    toast(binDeleteToast(result, binIds.length));
    state.binMasterSelectedBins.clear();
    await loadBins();
  }

  async function deleteAllDealerBins() {
    const dealerCode = cleanDealerCode($('#binManagementDealer')?.value || currentDealerCode());
    if (!dealerCode) throw new Error('Select dealer first');
    if (!confirmBinDelete(`Delete ALL BIN locations for dealer ${dealerCode}?`)) return;
    const result = await api(`/api/bin-master/dealer/${encodeURIComponent(dealerCode)}`, { method: 'DELETE' });
    toast(`${binDeleteToast(result, state.binMasterTotal)} Dealer ${dealerCode}.`);
    state.binMasterSelectedBins.clear();
    await loadBins();
  }

  async function editBin(binId) {
    const bin = findBinRow(binId);
    if (!bin) throw new Error('Bin not found');
    const dealerInput = window.prompt('Dealer Code', bin.dealerCode || '');
    if (dealerInput === null) return;
    const dealerCode = cleanDealerCode(dealerInput);
    const binInput = window.prompt('Bin Code', bin.binCode || '');
    if (binInput === null) return;
    const binCode = cleanDealerCode(binInput);
    const categoryInput = window.prompt('Category', bin.category || '');
    if (categoryInput === null) return;
    if (!dealerCode) throw new Error('Dealer code is required');
    if (!binCode) throw new Error('Bin code is required');
    await api(`/api/bin-master/${encodeURIComponent(binId)}`, {
      method: 'PUT',
      body: { dealerCode, binCode, binName: binCode, category: categoryInput.trim(), active: bin.active !== false }
    });
    toast('Bin updated');
    if ($('#binManagementDealer')) $('#binManagementDealer').value = dealerCode;
    await loadBins();
  }

  async function setBinActive(binId, active) {
    const bin = findBinRow(binId);
    if (!bin) throw new Error('Bin not found');
    if (!active && Number(bin.availableQty || 0) > 0) {
      throw new Error(`BIN ${bin.binCode} has available stock and cannot be set inactive. Transfer or remove its stock first.`);
    }
    if (!window.confirm(`${active ? 'Activate' : 'Deactivate'} BIN ${bin.binCode}?`)) return;
    await api(`/api/bin-master/${encodeURIComponent(binId)}`, {
      method: 'PUT',
      body: { dealerCode: bin.dealerCode, binCode: bin.binCode, binName: bin.binName || bin.binCode, category: bin.category || '', active }
    });
    toast(`BIN ${bin.binCode} ${active ? 'activated' : 'deactivated'}`);
    await loadBins();
  }

  async function selectBinsForLabels(binCodes = [], dealerCode = '') {
    const dealer = cleanDealerCode(dealerCode || $('#binManagementDealer')?.value || currentDealerCode());
    if (!dealer) throw new Error('Select dealer first');
    if ($('#plainBinDealer')) $('#plainBinDealer').value = dealer;
    await loadPlainBinOptions();
    const available = new Set((state.plainBinLocations || []).map(bin => binOptionKey(bin.binCode || bin.binLocation)));
    const selected = binCodes.map(cleanDealerCode).filter(code => available.has(binOptionKey(code)));
    state.plainBinSelectedBins = new Set(selected);
    $$('.plain-bin-option').forEach(box => { box.checked = selected.includes(cleanDealerCode(box.value)); });
    updatePlainBinSelectedView();
    $('#plainBinLabelMode').value = selected.length > 1 ? 'bulk' : 'single';
    updatePlainBinLabelMode();
    setBinWorkspaceMode('binLabelPrintTab', { binsLoaded: true });
    schedulePlainBinPreview();
  }

  function setBinWorkspaceMode(target, options = {}) {
    const allowedTarget = ['binTransferMainTab', 'binSequenceTab', 'binLabelPrintTab'].includes(target) ? target : 'binTransferMainTab';
    $$('.bin-operation-tab').forEach(button => {
      const active = button.dataset.binOperation === allowedTarget;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
    });
    $$('.bin-workspace-panel').forEach(panel => {
      const active = panel.id === allowedTarget;
      panel.classList.toggle('active', active);
      panel.hidden = !active;
    });
    if (allowedTarget === 'binSequenceTab') {
      loadBins().catch(error => toast(error.message, 'error'));
    } else if (allowedTarget === 'binLabelPrintTab' && !options.binsLoaded) {
      const dealerCode = cleanDealerCode($('#plainBinDealer')?.value || currentDealerCode());
      if ($('#plainBinDealer') && dealerCode) $('#plainBinDealer').value = dealerCode;
      updatePlainBinLabelMode();
      updatePlainBinOutputMode();
      if (plainBinLoadedDealer !== dealerCode) {
        loadPlainBinOptions().catch(error => toast(error.message, 'error'));
      }
    }
  }

  function showBinCreateMode(mode = 'single') {
    const single = mode !== 'sequence';
    $('#binMasterForm')?.toggleAttribute('hidden', !single);
    $('#bulkBinForm')?.toggleAttribute('hidden', single);
    $('#showSingleBinCreateBtn')?.classList.toggle('primary', single);
    $('#showSingleBinCreateBtn')?.classList.toggle('light', !single);
    $('#showSequenceBinCreateBtn')?.classList.toggle('primary', !single);
    $('#showSequenceBinCreateBtn')?.classList.toggle('light', single);
  }

  function openBinCreateDialog() {
    const dealerCode = cleanDealerCode($('#binManagementDealer')?.value || currentDealerCode());
    ['#binMasterForm', '#bulkBinForm'].forEach(selector => {
      const dealer = $(`[name="dealerCode"]`, $(selector));
      if (dealer && dealerCode) dealer.value = dealerCode;
    });
    showBinCreateMode('single');
    const dialog = $('#binCreateDialog');
    if (dialog?.showModal) dialog.showModal();
    else if (dialog) dialog.setAttribute('open', '');
  }

  async function exportBinMaster() {
    const dealerCode = cleanDealerCode($('#binManagementDealer')?.value || currentDealerCode());
    const search = ($('#binManagementSearch')?.value || '').trim();
    if (!dealerCode) throw new Error('Select dealer first');
    const query = new URLSearchParams({ dealerCode });
    if (search) query.set('q', search);
    await downloadGet(`/api/bin-master/export?${query.toString()}`, `Bin_Master_${dealerCode}.csv`);
  }

  function optionList(items, placeholder) {
    return `<option value="">${escapeHtml(placeholder)}</option>` + items.map((item, index) => {
      const value = typeof item === 'string' ? item : item.binCode || item.partNumber || '';
      const label = typeof item === 'string' ? item : item.label || item.binName || item.binCode || item.partNumber || '';
      return `<option value="${escapeHtml(value)}">${index + 1}. ${escapeHtml(label)}</option>`;
    }).join('');
  }

  function sortSourceBins(items = []) {
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    return [...items].sort((left, right) => {
      const leftValue = binOptionValue(left);
      const rightValue = binOptionValue(right);
      return collator.compare(leftValue, rightValue);
    });
  }

  function filterBinSearch(items, query) {
    return window.DAKSH_BIN_TRANSFER_SEARCH.filterBins(items, query, binOptionValue);
  }

  function sourceBinOptionList(items) {
    const sortedItems = sortSourceBins(items);
    return '<option value="ALL">All</option>' + sortedItems.map((item, index) => {
      const value = typeof item === 'string' ? item : item.binCode || item.binLocation || item.bin || '';
      const label = typeof item === 'string' ? item : item.label || item.binName || item.binCode || item.binLocation || item.bin || '';
      return value ? `<option value="${escapeHtml(value)}">${index + 1}. ${escapeHtml(label)}</option>` : '';
    }).join('');
  }

  function activeBinTransferForm() {
    const activeForms = $$('.bin-transfer-panel.active form');
    return activeForms.find((form) => $('.bin-transfer-dealer', form)) || $('#binTransferForm');
  }

  function binTransferCriteria(form = activeBinTransferForm()) {
    const sourceSelect = $('[name="sourceBin"], [name="fromBin"]', form);
    const selectedBins = sourceSelect?.multiple ? Array.from(sourceSelect.selectedOptions).map((option) => option.value).filter(Boolean) : [];
    const selectAll = selectedBins.includes('ALL');
    const validBins = sourceSelect ? Array.from(sourceSelect.options).filter((option) => option.value && option.value !== 'ALL').map((option) => option.value) : [];
    const fromBins = selectAll ? validBins : selectedBins.filter((bin) => bin !== 'ALL');
    const dealerCode = cleanDealerCode($('[name="dealerCode"]', form)?.value || '');
    return {
      dealerCode,
      auditId: binTransferAuditIdForDealer(dealerCode),
      fromBins,
      allSourceBins: selectAll,
      fromBin: selectAll ? 'ALL' : fromBins.length === 1 ? fromBins[0] : fromBins.join(','),
      toBin: $('[name="destinationBin"], [name="toBin"]', form)?.value || ''
    };
  }

  function syncSourceBinPicker(select) {
    if (!select) return;
    const picker = select.closest('.bin-transfer-source-picker');
    if (!picker) return;
    const chosen = Array.from(select.selectedOptions).map((option) => option.value).filter(Boolean);
    const allOption = $('.bin-transfer-source-all', picker);
    const list = $('.bin-transfer-source-options', picker);
    const bins = Array.from(select.options).filter((option) => option.value && option.value !== 'ALL');
    setText('binTransferSourceCount', `${bins.length} bins`);
    const menuCount = $('.bin-transfer-source-menu-count', picker);
    if (menuCount) menuCount.textContent = `${bins.length} bins`;
    const everyBinSelected = bins.length > 0 && bins.every((option) => chosen.includes('ALL') || chosen.includes(option.value));
    const someBinsSelected = chosen.includes('ALL') || bins.some((option) => chosen.includes(option.value));
    if (allOption) {
      allOption.checked = everyBinSelected;
      allOption.indeterminate = someBinsSelected && !everyBinSelected;
    }
    const sortedBins = bins.sort((left, right) => left.value.localeCompare(right.value, undefined, { numeric: true, sensitivity: 'base' }));
    const searchInput = $('.bin-transfer-source-search', picker);
    const search = String(searchInput?.value || '').trim();
    const visibleBins = filterBinSearch(sortedBins, search);
    const selectedForVisible = chosen.includes('ALL') ? bins.map((option) => option.value) : chosen;
    const everyVisibleSelected = visibleBins.length > 0 && visibleBins.every((option) => selectedForVisible.includes(option.value));
    const someVisibleSelected = visibleBins.some((option) => selectedForVisible.includes(option.value));
    if (allOption) {
      allOption.checked = everyVisibleSelected;
      allOption.indeterminate = someVisibleSelected && !everyVisibleSelected;
    }
    if (list) list.innerHTML = visibleBins.map((option) => {
      return `<label class="bin-transfer-source-option"><input type="checkbox" data-source-bin="${escapeHtml(option.value)}" ${chosen.includes('ALL') || chosen.includes(option.value) ? 'checked' : ''}> ${escapeHtml(option.textContent)}</label>`;
    }).join('');
    const count = search
      ? visibleBins.length
        ? `${visibleBins.length} matching bin${visibleBins.length === 1 ? '' : 's'} found`
        : '0 matching bins found. No matching bin found.'
      : `${bins.length} bins`;
    setText('binTransferSourceCount', count);
    if (menuCount) menuCount.textContent = count;
    if (search && !visibleBins.length && list) list.innerHTML = '<div class="bin-transfer-source-option muted">No matching bin found.</div>';
    const trigger = $('.bin-transfer-source-trigger', picker);
    const value = $('.bin-transfer-source-value', trigger);
    if (value) value.textContent = chosen.includes('ALL') || everyBinSelected ? 'All Bins Selected' : chosen.length ? `${chosen.length} Selected` : 'Select source bins';
  }

  function setSourceBins(select, values) {
    if (!select) return;
    const selected = new Set(values);
    Array.from(select.options).forEach((option) => { option.selected = selected.has(option.value); });
    syncSourceBinPicker(select);
  }

  function destinationBinPlaceholder(data, bins) {
    return bins.length ? 'Select Transfer To Bin' : (data.message || 'No destination bins found. Please create bins in Bin Master / Sequence Creation.');
  }

  function binOptionValue(item) {
    return typeof item === 'string' ? item : item.binCode || item.binLocation || item.bin || item.value || '';
  }

  function binOptionKey(value) {
    return String(value || '').trim().toUpperCase();
  }

  function setBinTransferSubmitDisabled(disabled) {
    const button = $('#binTransferSubmitSelectedBtn');
    if (button) button.disabled = disabled;
  }

  function applyDestinationBinOptions(data = {}, preferredValue = '') {
    const sourceBins = data.bins || data.destinationBins || data.toBins || [];
    const explicitBin = String(state.binTransferExplicitDestinationBin || '').trim();
    const bins = explicitBin && !sourceBins.some((bin) => binOptionKey(binOptionValue(bin)) === binOptionKey(explicitBin))
      ? [...sourceBins, { binCode: explicitBin, binName: `${explicitBin} (new destination)` }]
      : sourceBins;
    state.binTransferDestinationBins = bins;
    const search = String($('.bin-transfer-destination-search')?.value || '').trim();
    const visibleBins = filterBinSearch(bins, search);
    const count = search
      ? visibleBins.length
        ? `${visibleBins.length} matching bin${visibleBins.length === 1 ? '' : 's'} found`
        : '0 matching bins found. No matching bin found.'
      : `${bins.length} bins`;
    setText('binTransferDestinationCount', count);
    const placeholder = search && !visibleBins.length
      ? 'No matching bin found.'
      : destinationBinPlaceholder(data, bins);
    const allowed = new Set(bins.map((bin) => binOptionKey(binOptionValue(bin))).filter(Boolean));
    $$('.bin-transfer-to').forEach((select) => {
      const nextValue = String(preferredValue || select.value || '').trim();
      const visibleKeys = new Set(visibleBins.map((bin) => binOptionKey(binOptionValue(bin))));
      const retained = nextValue && !visibleKeys.has(binOptionKey(nextValue)) && allowed.has(binOptionKey(nextValue))
        ? `<option value="${escapeHtml(nextValue)}" selected hidden>${escapeHtml(nextValue)}</option>`
        : '';
      select.innerHTML = `<option value="">${escapeHtml(placeholder)}</option>${retained}${visibleBins.map((bin, index) => {
        const value = binOptionValue(bin);
        return `<option value="${escapeHtml(value)}">${index + 1}. ${escapeHtml(value)}</option>`;
      }).join('')}`;
      select.value = nextValue && allowed.has(binOptionKey(nextValue)) ? nextValue : '';
      select.title = bins.length ? '' : placeholder;
    });
    $$('.bin-transfer-row-to').forEach((select) => {
      const current = select.value;
      const preferred = current && allowed.has(binOptionKey(current)) ? current : '';
      select.dataset.preferredValue = preferred;
      if (select.dataset.optionsLoaded === 'true') {
        select.innerHTML = destinationOptions(preferred, select.closest('tr')?.dataset.currentBin || '');
        select.value = preferred;
      }
      if (!preferred) select.dataset.manual = '';
    });
    if (!bins.length && state.binTransferParts.length) {
      const messageNode = $('#binTransferMessage');
      if (messageNode) { messageNode.className = 'form-message'; messageNode.textContent = placeholder; }
    }
    setBinTransferSubmitDisabled(!bins.length);
    syncBinTransferRowDestinations();
    return bins;
  }

  async function loadBinTransferDestinationBins(dealerCode, sourceBins = [], preferredValue = '') {
    const requestVersion = ++binTransferDestinationRequestVersion;
    if (!dealerCode) {
      state.binTransferDestinationBins = [];
      setText('binTransferDestinationCount', '0 bins');
      $$('.bin-transfer-to').forEach((select) => {
        select.innerHTML = '<option value="">Select Transfer To Bin</option>';
        select.value = '';
        select.title = '';
      });
      setBinTransferSubmitDisabled(true);
      return [];
    }
    const query = new URLSearchParams({ dealerCode });
    // Keep the shared destination catalogue complete. Each row excludes its
    // own current bin when its destination options are rendered.
    const auditId = binTransferAuditIdForDealer(dealerCode);
    if (auditId) query.set('auditId', auditId);
    if (sourceBins.includes('ALL')) query.set('sourceBin', 'ALL');
    else sourceBins.forEach((bin) => query.append('sourceBins', bin));
    const data = await api(`/api/bin-transfer/destination-bins?${query.toString()}`);
    if (requestVersion !== binTransferDestinationRequestVersion) return state.binTransferDestinationBins;
    return applyDestinationBinOptions(data, preferredValue);
  }

  function partAvailableQty(part = {}) {
    return Number(part.availableQty || part.quantity || 0);
  }

  function selectedMainDestinationBin() {
    return String($('#binTransferToBin')?.value || '').trim();
  }

  function selectedBinTransferSourceBins(root = activeBinTransferPartRoot()) {
    return Array.from(new Set($$('.bin-transfer-check:checked', root)
      .map((box) => String(box.closest('tr')?.dataset.currentBin || '').trim())
      .filter(Boolean)));
  }

  async function refreshBinTransferDestinationEligibility() {
    const form = activeBinTransferForm();
    const { dealerCode, fromBins } = binTransferCriteria(form);
    if (!dealerCode) return [];
    // Once rows are selected, use their actual source locations—not merely
    // the picker selection—to determine which shared destinations are valid.
    const actualSources = selectedBinTransferSourceBins();
    return loadBinTransferDestinationBins(dealerCode, actualSources.length ? actualSources : fromBins, selectedMainDestinationBin());
  }

  function destinationOptions(selectedValue = '', currentBin = '') {
    const selectedKey = binOptionKey(selectedValue);
    const sourceKey = binOptionKey(currentBin);
    const eligibleBins = (state.binTransferDestinationBins || []).filter((bin) => !sourceKey || binOptionKey(binOptionValue(bin)) !== sourceKey);
    return '<option value="">Select Transfer To Bin</option>' + eligibleBins.map((bin, index) => {
      const value = binOptionValue(bin);
      const selected = selectedKey && binOptionKey(value) === selectedKey ? ' selected' : '';
      return `<option value="${escapeHtml(value)}"${selected}>${index + 1}. ${escapeHtml(value)}</option>`;
    }).join('');
  }

  function prepareBinTransferDestinationSelect(select, selectedValue = '') {
    if (!select || select.dataset.optionsLoaded === 'true') return;
    const preferred = selectedValue || select.dataset.preferredValue || '';
    select.innerHTML = destinationOptions(preferred, select.closest('tr')?.dataset.currentBin || '');
    select.dataset.optionsLoaded = 'true';
    if (preferred) select.value = preferred;
  }

  function binTransferPartDraftKey(partNumber, binCode) {
    return `${String(partNumber || '').trim().toUpperCase()}::${String(binCode || '').trim().toUpperCase()}`;
  }

  function captureBinTransferPartDrafts() {
    $$('#binTransferPartsRows tr[data-part]').forEach((row) => {
      state.binTransferPartDrafts.set(binTransferPartDraftKey(row.dataset.part, row.dataset.currentBin), {
        checked: Boolean($('.bin-transfer-check', row)?.checked),
        quantity: Number($('.bin-transfer-qty', row)?.value || 0),
        destination: String($('.bin-transfer-row-to', row)?.value || ''),
        manualDestination: $('.bin-transfer-row-to', row)?.dataset.manual === 'true'
      });
    });
  }

  function binTransferPartRows(parts = []) {
    return parts.map((part, index) => {
      const availableQty = partAvailableQty(part);
      const draft = state.binTransferPartDrafts.get(binTransferPartDraftKey(part.partNumber, part.currentBin));
      const defaultDestination = draft?.destination || selectedMainDestinationBin();
      const quantity = draft?.quantity > 0 ? Math.min(draft.quantity, availableQty) : availableQty || 1;
      return `
        <tr data-index="${index}" data-part="${escapeHtml(part.partNumber)}" data-current-bin="${escapeHtml(part.currentBin)}">
          <td><input class="bin-transfer-check" type="checkbox" value="${index}" ${draft?.checked ? 'checked' : ''}></td>
          <td>${partLink(part.partNumber)}</td>
          <td>${escapeHtml(part.partDescription)}</td>
          <td>${escapeHtml(part.productCategory || part.category)}</td>
          <td>${escapeHtml(part.currentBin)}</td>
          <td><select class="bin-transfer-row-to select-control" data-preferred-value="${escapeHtml(defaultDestination)}"><option value="">Select Transfer To Bin</option></select></td>
          <td>${escapeHtml(availableQty)}</td>
          <td><input class="bin-transfer-qty input-control" type="number" min="1" max="${escapeHtml(availableQty)}" value="${escapeHtml(quantity)}" data-part="${escapeHtml(part.partNumber)}"></td>
          <td>${escapeHtml(part.dealerCode)}</td>
          <td><span class="muted">Ready</span></td>
        </tr>
      `;
    }).join('');
  }

  function activeBinTransferPartRoot() {
    return $('#binTransferMainTab');
  }

  function syncBinTransferRowDestinations({ selectedOnly = true, force = false } = {}) {
    const value = selectedMainDestinationBin();
    if (!value) return;
    $$('.bin-transfer-row-to').forEach((select) => {
      const row = select.closest('tr');
      const checked = $('.bin-transfer-check', row)?.checked;
      if (selectedOnly && !checked) return;
      if (!force && select.dataset.manual === 'true') return;
      select.dataset.preferredValue = value;
      if (select.dataset.optionsLoaded === 'true') select.value = value;
    });
  }

  function selectedBinTransferParts(root = activeBinTransferPartRoot()) {
    return $$('.bin-transfer-check:checked', root).map((box) => {
      const part = state.binTransferParts[Number(box.value)];
      if (!part) return null;
      const row = box.closest('tr');
      const qtyInput = row?.querySelector('.bin-transfer-qty');
      const destinationSelect = row?.querySelector('.bin-transfer-row-to');
      const destinationBin = cleanDealerCode(destinationSelect?.value || destinationSelect?.dataset.preferredValue || '');
      const qty = Number(qtyInput?.value || partAvailableQty(part));
      return { ...part, qty, destinationBin };
    }).filter(Boolean);
  }

  function normalizeBinTransferPartsResponse(data) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.parts)) return data.parts;
    if (Array.isArray(data?.data)) return data.data;
    if (Array.isArray(data?.rows)) return data.rows;
    return [];
  }

  function renderBinTransferParts(parts = [], message = 'No scanned parts found for selected dealer and source bin.') {
    captureBinTransferPartDrafts();
    state.binTransferParts = parts;
    if (!parts.length && message) state.binTransferLoadedParts = state.binTransferLoadedParts || [];
    setText('binTransferPartsCount', `${parts.length} parts`);
    const rows = binTransferPartRows(parts);
    const tableBody = $('#binTransferPartsRows');
    if (tableBody) {
      tableBody.innerHTML = rows || `<tr><td colspan="10" class="muted">${escapeHtml(message)}</td></tr>`;
      $$('.bin-transfer-row-to', tableBody).forEach((select) => {
        const row = select.closest('tr');
        const draft = state.binTransferPartDrafts.get(binTransferPartDraftKey(row?.dataset.part, row?.dataset.currentBin));
        if (draft?.manualDestination && draft.destination) {
          select.dataset.manual = 'true';
          prepareBinTransferDestinationSelect(select, draft.destination);
          select.value = draft.destination;
        }
      });
    }
    const selectAll = $('#binTransferSelectAll');
    if (selectAll) selectAll.checked = false;
    const messageNode = $('#binTransferMessage');
    if (messageNode) {
      messageNode.className = parts.length ? 'form-message success' : 'form-message';
      messageNode.textContent = parts.length ? `${parts.length} part(s) loaded. Select rows and choose destination bins.` : message;
    }
    const hasSourceBin = Boolean(binTransferCriteria(activeBinTransferForm()).fromBin);
    setBinTransferSubmitDisabled(!parts.length || !hasSourceBin || !(state.binTransferDestinationBins || []).length);
  }

  function setBinTransferLoading(message) {
    const option = `<option value="">${escapeHtml(message)}</option>`;
    $$('.bin-transfer-from').forEach((select) => { select.innerHTML = option; select.value = ''; });
    $$('.bin-transfer-to').forEach((select) => { select.innerHTML = option; select.value = ''; });
    setText('binTransferSourceCount', '0 bins');
    setText('binTransferDestinationCount', '0 bins');
    setBinTransferSubmitDisabled(true);
    $('#binTransferPartsRows').innerHTML = `<tr><td colspan="10" class="muted">${escapeHtml(message)}</td></tr>`;
    setText('binTransferPartsCount', 'Loading...');
  }

  function setBinTransferLoadError(message = 'Could not load bins. Click Refresh to try again.') {
    const option = '<option value="">Bins unavailable — retry</option>';
    $$('.bin-transfer-from').forEach((select) => { select.innerHTML = option; select.value = ''; });
    $$('.bin-transfer-to').forEach((select) => { select.innerHTML = option; select.value = ''; });
    state.binTransferDestinationBins = [];
    setText('binTransferSourceCount', 'Unavailable');
    setText('binTransferDestinationCount', 'Unavailable');
    setBinTransferSubmitDisabled(true);
    setText('binTransferPartsCount', 'Unavailable');
    const text = `${message || 'Could not load bins.'} Click Refresh to try again.`;
    if ($('#binTransferPartsRows')) $('#binTransferPartsRows').innerHTML = `<tr><td colspan="10" class="muted">${escapeHtml(text)}</td></tr>`;
    const messageNode = $('#binTransferMessage');
    if (messageNode) {
      messageNode.className = 'form-message error';
      messageNode.textContent = text;
    }
  }

  let binTransferStockRefreshTimer = null;
  let binTransferBinsPending = null;
  let binTransferBinsRequestVersion = 0;
  let binTransferDestinationRequestVersion = 0;
  let binTransferPartsRequestVersion = 0;
  let binTransferResolvedAudit = { dealerCode: '', auditId: '' };
  function binTransferAuditIdForDealer(dealerCode) {
    const normalizedDealer = cleanDealerCode(dealerCode || '');
    if (state.activeAudit && cleanDealerCode(state.activeAudit.dealerCode) === normalizedDealer) {
      return clean(state.activeAudit.auditId || '');
    }
    if (binTransferResolvedAudit.dealerCode === normalizedDealer) return binTransferResolvedAudit.auditId;
    return activeAuditIdForDealer(normalizedDealer);
  }
  function queueBinTransferStockRefresh() {
    clearTimeout(binTransferStockRefreshTimer);
    binTransferStockRefreshTimer = setTimeout(async () => {
      const form = activeBinTransferForm();
      const { dealerCode } = binTransferCriteria(form);
      if (!dealerCode) return;
      const shouldReloadParts = binTransferPartsRequested;
      try {
        await loadBinTransferBins(dealerCode);
      } catch (error) {
        console.warn('BIN_TRANSFER_STOCK_REFRESH_FAILED', error);
      }
    }, 100);
  }

  function loadBinTransferBins(dealerCode, auditId = '') {
    const normalizedDealer = cleanDealerCode(dealerCode || '');
    const normalizedAudit = clean(auditId || '');
    const scopeKey = `${normalizedDealer}::${normalizedAudit}`;
    if (binTransferBinsPending?.scopeKey === scopeKey) return binTransferBinsPending.promise;
    const requestVersion = ++binTransferBinsRequestVersion;
    binTransferDestinationRequestVersion += 1;
    binTransferPartsRequestVersion += 1;
    const promise = loadBinTransferBinsRequest(normalizedDealer, normalizedAudit, requestVersion).finally(() => {
      if (binTransferBinsPending?.promise === promise) binTransferBinsPending = null;
    });
    binTransferBinsPending = { scopeKey, promise };
    return promise;
  }

  async function loadBinTransferBinsRequest(dealerCode, auditId, requestVersion) {
    captureBinTransferPartDrafts();
    const previousCriteria = binTransferCriteria();
    const preserveSelection = previousCriteria.dealerCode === dealerCode
      && binTransferResolvedAudit.dealerCode === dealerCode;
    const previousSourceBins = preserveSelection
      ? (previousCriteria.allSourceBins ? ['ALL'] : previousCriteria.fromBins)
      : [];
    const previousDestination = preserveSelection ? previousCriteria.toBin : '';
    if (!preserveSelection) {
      state.binTransferPartDrafts.clear();
      const sourceSearch = $('.bin-transfer-source-search');
      const destinationSearch = $('.bin-transfer-destination-search');
      if (sourceSearch) sourceSearch.value = '';
      if (destinationSearch) destinationSearch.value = '';
    }
    state.binTransferLoadedParts = [];
    state.binTransferExplicitDestinationBin = '';
    if (!dealerCode) {
      if (requestVersion !== binTransferBinsRequestVersion) return;
      binTransferResolvedAudit = { dealerCode: '', auditId: '' };
      state.binTransferDestinationBins = [];
      setText('binTransferSourceCount', '0 bins');
      setText('binTransferDestinationCount', '0 bins');
      $$('.bin-transfer-from').forEach((select) => { select.innerHTML = '<option value="">Select Source Bin</option>'; });
      $$('.bin-transfer-to').forEach((select) => { select.innerHTML = '<option value="">Select Transfer To Bin</option>'; });
      setBinTransferSubmitDisabled(true);
      renderBinTransferParts([], 'Select Dealer Code and Source Bin, then click Show Parts.');
      return;
    }
    setBinTransferLoading('Loading bin locations...');
    let data;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const query = new URLSearchParams({ dealerCode });
        if (auditId) query.set('auditId', auditId);
        data = await api(`/api/bin-transfer/bins?${query.toString()}`);
        break;
      } catch (error) {
        if (requestVersion !== binTransferBinsRequestVersion) return;
        // Railway can briefly return 503 while PostgreSQL reconnects or the
        // service is starting. Retry this read with backoff so the page does
        // not remain stuck in its loading state after the database recovers.
        if (Number(error.status) !== 503 || attempt >= 2) {
          setBinTransferLoadError(error.message);
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 1800 : 3500));
      }
    }
    // A slower response for a previous dealer/audit must never replace the
    // options for the scope the operator selected most recently.
    if (requestVersion !== binTransferBinsRequestVersion) return;
    binTransferResolvedAudit = {
      dealerCode,
      auditId: clean(data?.auditId || auditId || '')
    };
    const bins = sortSourceBins(Array.isArray(data?.bins) ? data.bins : Array.isArray(data?.sourceBins) ? data.sourceBins : []);
    const destinationBins = Array.isArray(data?.destinationBins) ? data.destinationBins : [];
    const fromOptions = sourceBinOptionList(bins);
    const firstSource = binOptionValue(bins[0]);
    const availableSourceKeys = new Set(bins.map((bin) => binOptionKey(binOptionValue(bin))));
    const retainedSourceBins = previousSourceBins.includes('ALL')
      ? ['ALL']
      : previousSourceBins.filter((bin) => availableSourceKeys.has(binOptionKey(bin)));
    const selectedSourceBins = retainedSourceBins.length ? retainedSourceBins : (firstSource ? [firstSource] : []);
    $$('.bin-transfer-from').forEach((select) => {
      select.innerHTML = fromOptions.replace('<option value="ALL">All</option>', '<option value="ALL">All bins</option>');
      setSourceBins(select, selectedSourceBins);
    });
    applyDestinationBinOptions({ bins: destinationBins.filter((bin) => !selectedSourceBins.includes('ALL')
      && !selectedSourceBins.some((source) => binOptionKey(binOptionValue(bin)) === binOptionKey(source))) }, previousDestination);
    if (selectedSourceBins.length) {
      await loadBinTransferParts(activeBinTransferForm());
    } else {
      renderBinTransferParts([], 'No active source bins have stock for this dealer.');
    }
  }

  function filterRenderedBinTransferParts() {
    const partFilter = String($('#binTransferPartSearch')?.value || '').trim().toUpperCase();
    const source = state.binTransferLoadedParts && state.binTransferLoadedParts.length ? state.binTransferLoadedParts : state.binTransferParts;
    const parts = partFilter
      ? source.filter((part) => String(part.partNumber || '').toUpperCase().includes(partFilter))
      : source;
    renderBinTransferParts(parts, partFilter ? 'No parts match the search in the displayed list.' : 'No scanned parts found for selected dealer and source bin.');
  }

  async function loadBinTransferParts(form = activeBinTransferForm()) {
    const requestVersion = ++binTransferPartsRequestVersion;
    const { dealerCode, auditId, fromBin, fromBins, allSourceBins } = binTransferCriteria(form);
    const partNumber = String($('[name="partNumber"]', form)?.value || '').trim();
    if (!dealerCode || !fromBins.length) {
      renderBinTransferParts([], 'Select one or more Source Bins to view available parts.');
      return;
    }
    captureBinTransferPartDrafts();
    $('#binTransferPartsRows').innerHTML = '<tr><td colspan="10" class="muted">Loading parts...</td></tr>';
    setText('binTransferPartsCount', 'Loading...');
    await loadBinTransferDestinationBins(dealerCode, allSourceBins ? ['ALL'] : fromBins, selectedMainDestinationBin()).catch((error) => console.warn('DESTINATION_BINS_LOAD_FAILED', error));
    if (requestVersion !== binTransferPartsRequestVersion) return;
    const query = new URLSearchParams({ dealerCode });
    if (auditId) query.set('auditId', auditId);
    if (allSourceBins) query.set('sourceBin', 'ALL');
    else fromBins.forEach((bin) => query.append('sourceBins', bin));
    if (partNumber) query.set('partNumber', partNumber);
    const data = await api(`/api/bin-transfer/parts?${query.toString()}`);
    if (requestVersion !== binTransferPartsRequestVersion) return;
    const responseParts = normalizeBinTransferPartsResponse(data);
    state.binTransferLoadedParts = responseParts;
    filterRenderedBinTransferParts();
  }

  async function deleteBinTransferStock({ wholeBin = false } = {}) {
    const form = $('#binTransferForm');
    const { dealerCode, fromBin } = binTransferCriteria(form);
    if (!dealerCode) return toast('Select a dealer first.', 'error');
    const body = { dealerCode, auditId: binTransferAuditIdForDealer(dealerCode), reason: 'Bin inventory removal' };
    let confirmation = '';
    if (wholeBin) {
      if (!fromBin || String(fromBin).toUpperCase() === 'ALL' || fromBin.includes(',')) return toast('Select one bin location first.', 'error');
      body.binCodes = [fromBin];
      confirmation = `Delete bin location ${fromBin} and all removable stock in it for dealer ${dealerCode}?`;
    } else {
      const selected = selectedBinTransferParts();
      if (!selected.length) return toast('Select at least one part row to delete.', 'error');
      body.items = selected.map((part) => ({ bin: part.currentBin, partNumber: part.partNumber }));
      const summary = Array.from(new Set(body.items.map((item) => `${item.partNumber} (${item.bin})`)));
      confirmation = `Delete ${selected.length} selected part row(s)?\n\n${summary.slice(0, 12).join('\n')}${summary.length > 12 ? `\n…and ${summary.length - 12} more` : ''}`;
    }
    confirmation += '\n\nThis soft-deletes the inward stock records with an audit trail. If later transfers or outward activity depend on that stock, deletion will be blocked until that activity is reversed.';
    if (!window.confirm(confirmation)) return;
    const response = await api('/api/bin-transfer/delete-stock', { method: 'POST', body });
    toast(`Deleted ${Number(response.deletedCount || 0)} stock scan(s)${wholeBin ? ` and ${Number(response.binsDeleted || 0)} bin location(s)` : ''}.`, 'success');
    await loadBinTransferBins(dealerCode);
    const source = wholeBin ? 'ALL' : fromBin;
    $$('.bin-transfer-from').forEach((select) => {
      if (Array.from(select.options).some((option) => option.value === source)) select.value = source;
    });
    await loadBinTransferParts(form);
  }

  async function loadBinTransferHistory() {
    const form = $('#binTransferHistoryFilters');
    const params = new URLSearchParams(form ? queryFromForm(form) : '');
    let dealerCode = cleanDealerCode(params.get('dealerCode') || '');
    if (!dealerCode || dealerCode === 'ALL') {
      dealerCode = cleanDealerCode($('.bin-transfer-dealer')?.value || currentDealerCode() || state.activeAudit?.dealerCode || '');
      if (dealerCode) params.set('dealerCode', dealerCode);
    }
    if (!dealerCode || dealerCode === 'ALL') {
      const rows = $('#binTransferHistoryRows');
      if (rows) rows.innerHTML = '<tr><td colspan="9" class="muted">Select a dealer to view transfer history.</td></tr>';
      return;
    }
    const activeAudit = state.activeAudit;
    if (activeAudit && cleanDealerCode(activeAudit.dealerCode) === dealerCode && activeAudit.auditId && !params.has('auditId')) {
      params.set('auditId', String(activeAudit.auditId));
    }
    const data = await api(`/api/bin-transfer/history?${params.toString()}`, { timeoutMs: 20000 });
    $('#binTransferHistoryRows').innerHTML = (data.history || []).map((item) => `
      <tr>
        <td>${escapeHtml(dateTime(item.transferredAt))}</td>
        <td>${escapeHtml(item.dealerCode)}</td>
        <td>${escapeHtml(item.fromBin)}</td>
        <td>${escapeHtml(item.toBin)}</td>
        <td>${partLink(item.partNumber)}</td>
        <td>${escapeHtml(item.partDescription)}</td>
        <td>${escapeHtml(item.qty)}</td>
        <td>${escapeHtml(item.transferType)}</td>
        <td>${escapeHtml(item.transferredBy)}</td>
      </tr>
    `).join('') || '<tr><td colspan="9" class="muted">No transfer history yet</td></tr>';
  }

  function confirmBinTransfer(fromBin, toBin) {
    return window.confirm(`Are you sure you want to transfer selected parts from ${fromBin} to ${toBin}?`);
  }

  async function submitUnifiedBinTransfer() {
    const form = $('#binTransferForm');
    const { dealerCode, auditId, fromBin } = binTransferCriteria(form);
    const selectedParts = selectedBinTransferParts();
    if (!dealerCode) return toast('Dealer required', 'error');
    if (!fromBin) return toast('Source Bin required', 'error');
    if (!selectedParts.length) return toast('Select at least one part to transfer', 'error');

    const selectedSourceBins = new Set(selectedParts.map((part) => String(part.currentBin || fromBin).trim().toUpperCase()));
    for (const part of selectedParts) {
      const destinationBin = String(part.destinationBin || '').trim();
      const availableQty = partAvailableQty(part);
      const qty = Number(part.qty);
      const sourceKey = String(part.currentBin || fromBin).toUpperCase();
      if (!destinationBin) return toast(`Transfer To Bin required for ${part.partNumber}`, 'error');
      if (destinationBin.toUpperCase() === sourceKey) return toast(`Destination cannot be same as Source Bin for ${part.partNumber}`, 'error');
      if (selectedSourceBins.has(destinationBin.toUpperCase())) {
        window.alert(`Transfer blocked: ${destinationBin} is also a source bin for one of the selected parts. Choose another active destination or create a new destination bin.`);
        return;
      }
      if (!Number.isFinite(qty) || qty <= 0) return toast(`Transfer Qty must be greater than 0 for ${part.partNumber}`, 'error');
      if (qty > availableQty) return toast(`Transfer Qty cannot exceed Available Qty for ${part.partNumber}`, 'error');
    }

    const destinations = Array.from(new Set(selectedParts.map((part) => part.destinationBin)));
    const confirmTarget = destinations.length === 1 ? destinations[0] : `${destinations.length} destination bins`;
    if (!confirmBinTransfer(fromBin, confirmTarget)) return;

    setBinTransferSubmitDisabled(true);
    try {
      const transferRequestId = window.crypto?.randomUUID?.() || `BTREQ-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await api('/api/bin-transfer/transfer', {
        method: 'POST',
        body: {
          dealerCode,
          auditId,
          transferRequestId,
          sourceBin: fromBin,
          destinationBin: selectedMainDestinationBin(),
          createNewDestination: Boolean(state.binTransferExplicitDestinationBin)
            && selectedParts.every((part) => binOptionKey(part.destinationBin) === binOptionKey(state.binTransferExplicitDestinationBin)),
          newDestinationBin: state.binTransferExplicitDestinationBin || undefined,
          selectedParts: selectedParts.map((part) => ({
            partNumber: part.partNumber,
            qty: part.qty,
            sourceBin: part.currentBin || fromBin,
            destinationBin: part.destinationBin
          }))
        }
      });
      selectedParts.forEach((part) => {
        state.binTransferPartDrafts.delete(binTransferPartDraftKey(part.partNumber, part.currentBin));
        const row = $$('#binTransferPartsRows tr[data-part]').find((item) =>
          binTransferPartDraftKey(item.dataset.part, item.dataset.currentBin) === binTransferPartDraftKey(part.partNumber, part.currentBin)
        );
        const checkbox = row?.querySelector('.bin-transfer-check');
        if (checkbox) checkbox.checked = false;
      });
      captureBinTransferPartDrafts();
      await refreshAfterBinTransfer();
      state.binTransferExplicitDestinationBin = '';
      window.DAKSH_NAV?.markSaved?.($('#binTransferForm'));
      window.DAKSH_NAV?.markSaved?.($('#binTransferPartsRows'));
      toast('Selected parts transferred');
    } finally {
      setBinTransferSubmitDisabled(!state.binTransferParts.length || !(state.binTransferDestinationBins || []).length);
    }
  }

  async function refreshAfterBinTransfer() {
    const criteria = binTransferCriteria(activeBinTransferForm());
    await loadBinTransferBins(criteria.dealerCode).catch(() => null);
    $$('.bin-transfer-dealer').forEach((select) => { select.value = criteria.dealerCode; });
    $$('.bin-transfer-from').forEach((select) => setSourceBins(select, criteria.fromBin && criteria.fromBin !== 'ALL' ? criteria.fromBin.split(',') : ['ALL']));
    if (criteria.fromBins.length === 1) await loadBinTransferDestinationBins(criteria.dealerCode, criteria.fromBins[0], criteria.toBin).catch(() => null);
    await Promise.all([
      loadBinTransferHistory().catch(() => null),
      loadScanHistory().catch(() => null)
    ]);
    queueDashboardRefresh(300);
    await loadBinLabelBins(criteria.dealerCode).catch(() => null);
    clearBinLabelSelection('Select updated bin(s), then click Show Parts.');
  }

  function selectedMultiValues(select) {
    if (select?.id === 'binLabelBins') {
      return $$('.bin-label-bin-option:checked').map((box) => String(box.value || '').trim()).filter(Boolean);
    }
    return Array.from(select?.selectedOptions || []).map((option) => String(option.value || '').trim()).filter(Boolean);
  }

  const binLabelAutosave = window.DAKSH_BIN_LABEL_AUTOSAVE.create({
    write: (dealerCode, preferences) => api('/api/bin-transfer/labels/preferences', {
      method: 'PUT', keepalive: true, body: { dealerCode, ...preferences }
    }),
    onError: () => setBinLabelMessage('Label settings could not be saved. Retrying automatically.', 'error')
  });
  let binLabelLoadVersion = 0;
  function queueBinLabelPreferences() {
    const form = $('#binLabelForm');
    if (!form || !form.checkValidity()) return;
    binLabelAutosave.queue(cleanDealerCode($('#binLabelDealer')?.value || currentDealerCode()), {
      settings: binLabelSettingsFromForm(), selectedBins: selectedMultiValues($('#binLabelBins')),
      selectedPartKeys: [...state.binLabelSelectedKeys], partSearch: $('#binLabelPartSearch')?.value || ''
    });
  }
  function applyBinLabelPreferences(preferences) {
    if (!preferences) return;
    const fields = { labelWidthMm:'binLabelWidth',labelHeightMm:'binLabelHeight',qrSizeMm:'binLabelQrSize',partFontSize:'binLabelPartFont',binFontSize:'binLabelBinFont',boldText:'binLabelBold',printArea:'binLabelPrintAreaMode',copies:'binLabelCopies' };
    Object.entries(fields).forEach(([key,id]) => { if ($('#'+id) && preferences.settings?.[key] !== undefined) $('#'+id).value = String(preferences.settings[key]); });
    const wanted = new Set(preferences.selectedBins || []);
    $('.bin-label-bin-option').forEach(box => { box.checked = wanted.has(box.value); });
    syncBinLabelBinsSelectAllState(); updateBinLabelBinsButton();
    if ($('#binLabelPartSearch')) $('#binLabelPartSearch').value = preferences.partSearch || '';
  }
  window.addEventListener('pagehide', () => { void binLabelAutosave.flushAll(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') void binLabelAutosave.flushAll(); });

  function binLabelSettingsFromForm() {
    const copies = Number($('#binLabelCopies')?.value || 1);
    return {
      labelWidthMm: Number($('#binLabelWidth')?.value || 70),
      labelHeightMm: Number($('#binLabelHeight')?.value || 28),
      qrSizeMm: Number($('#binLabelQrSize')?.value || 20),
      partFontSize: Number($('#binLabelPartFont')?.value || 12),
      binFontSize: Number($('#binLabelBinFont')?.value || 18),
      boldText: $('#binLabelBold')?.value !== 'false',
      printArea: $('#binLabelPrintAreaMode')?.value || 'full',
      copies: Number.isFinite(copies) ? Math.max(1, copies) : 1
    };
  }

  function selectedBinLabelParts() {
    return (state.binLabelParts || []).map((part) => {
      if (!state.binLabelSelectedKeys.has(binLabelPartKey(part))) return null;
      return {
        binNumber: part.binNumber,
        partNumber: part.partNumber
      };
    }).filter(Boolean);
  }

  function binLabelSelectedPartKeys() {
    return state.binLabelSelectedKeys || new Set();
  }

  function binLabelPartKey(part = {}) {
    return `${String(part.binNumber || '').trim().toUpperCase()}::${String(part.partNumber || '').trim().toUpperCase()}`;
  }

  function filteredBinLabelParts(parts = state.binLabelParts || []) {
    const search = String($('#binLabelPartSearch')?.value || '').trim().toUpperCase();
    if (!search) return parts.map((part, index) => ({ part, index }));
    return parts
      .map((part, index) => ({ part, index }))
      .filter(({ part }) => [part.partNumber, part.partDescription, part.binNumber]
        .some((value) => String(value || '').toUpperCase().includes(search)));
  }

  function syncBinLabelSelectAllState() {
    const boxes = $$('.bin-label-part-check');
    const visibleBoxes = boxes.filter((box) => box.closest('tr')?.hidden !== true);
    const checkedVisible = visibleBoxes.filter((box) => box.checked);
    if ($('#binLabelSelectAllParts')) {
      $('#binLabelSelectAllParts').checked = visibleBoxes.length > 0 && checkedVisible.length === visibleBoxes.length;
      $('#binLabelSelectAllParts').indeterminate = checkedVisible.length > 0 && checkedVisible.length < visibleBoxes.length;
    }
  }

  function clearBinLabelSelection(message = 'Select Dealer Code and bin(s), then click Show Parts.') {
    state.binLabelParts = [];
    state.binLabelSelectedKeys = new Set();
    state.binLabelPreviewItems = [];
    state.binLabelSettings = null;
    setText('binLabelPartsCount', '0 parts');
    setText('binLabelPreviewCount', '0 labels');
    if ($('#binLabelPartsRows')) $('#binLabelPartsRows').innerHTML = `<tr><td colspan="5" class="muted">${escapeHtml(message)}</td></tr>`;
    if ($('#binLabelPreviewArea')) $('#binLabelPreviewArea').innerHTML = '';
    if ($('#binLabelPrintArea')) $('#binLabelPrintArea').innerHTML = '';
    if ($('#binLabelSelectAllParts')) $('#binLabelSelectAllParts').checked = false;
    if ($('#binLabelPartSearch')) $('#binLabelPartSearch').value = '';
    const messageNode = $('#binLabelMessage');
    if (messageNode) {
      messageNode.className = 'form-message';
      messageNode.textContent = message;
    }
  }

  function setBinLabelMessage(message, type = '') {
    const messageNode = $('#binLabelMessage');
    if (!messageNode) return;
    messageNode.className = type ? `form-message ${type}` : 'form-message';
    messageNode.textContent = message;
  }

  function renderBinLabelBins(bins = []) {
    state.binLabelBins = bins;
    const select = $('#binLabelBins');
    if (select) {
      select.innerHTML = bins.length
      ? bins.map((bin) => {
        const value = binOptionValue(bin);
        return `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`;
      }).join('')
      : '<option value="">No bins found</option>';
    }
    const panel = $('#binLabelBinsPanel');
    if (panel) {
      panel.innerHTML = bins.length ? `<label class="bin-label-multi-option bin-label-select-all-option"><input id="binLabelSelectAllBins" type="checkbox"><span>Select All Bins</span></label><div class="bin-label-multi-divider" role="separator"></div>${bins.map((bin, index) => {
        const value = binOptionValue(bin);
        return `<label class="bin-label-multi-option"><input class="bin-label-bin-option" type="checkbox" value="${escapeHtml(value)}" data-index="${escapeHtml(index)}"><span>${escapeHtml(value)}</span></label>`;
      }).join('')}` : '<div class="bin-label-multi-empty">No bins found</div>';
    }
    updateBinLabelBinsButton();
  }

  function syncBinLabelBinsSelectAllState() {
    const boxes = $$('.bin-label-bin-option');
    const checkedCount = boxes.filter((box) => box.checked).length;
    const selectAll = $('#binLabelSelectAllBins');
    if (selectAll) {
      selectAll.checked = boxes.length > 0 && checkedCount === boxes.length;
      selectAll.indeterminate = checkedCount > 0 && checkedCount < boxes.length;
    }
    const select = $('#binLabelBins');
    if (select) {
      const selectedValues = new Set(boxes.filter((box) => box.checked).map((box) => box.value));
      Array.from(select.options).forEach((option) => {
        option.selected = selectedValues.has(option.value);
      });
    }
  }

  function updateBinLabelBinsButton() {
    const values = selectedMultiValues($('#binLabelBins'));
    const button = $('#binLabelBinsButton');
    if (!button) return;
    const label = values.length ? (values.length === 1 ? values[0] : `${values.length} bins selected`) : 'Select Bin(s)';
    const labelNode = button.querySelector('.ds-select-label');
    if (labelNode) labelNode.textContent = label;
    else button.textContent = label;
    button.title = values.join(', ');
  }

  async function loadBinLabelBins(dealerCode = cleanDealerCode($('#binLabelDealer')?.value || currentDealerCode())) {
    const loadVersion = ++binLabelLoadVersion;
    if ($('#binLabelDealer') && dealerCode) $('#binLabelDealer').value = dealerCode;
    if (!dealerCode) {
      renderBinLabelBins([]);
      clearBinLabelSelection('Select Dealer Code to load bins.');
      return [];
    }
    renderBinLabelBins([]);
    clearBinLabelSelection('Loading bins...');
    // Pull the centralized active Bin Master so new empty bins are immediately
    // printable while archived/inactive bins remain excluded.
    const [data, saved] = await Promise.all([
      api(`/api/qr/bins?dealerCode=${encodeURIComponent(dealerCode)}`),
      api(`/api/bin-transfer/labels/preferences?dealerCode=${encodeURIComponent(dealerCode)}`)
    ]);
    if (loadVersion !== binLabelLoadVersion || cleanDealerCode($('#binLabelDealer')?.value) !== dealerCode) return [];
    const preferences = binLabelAutosave.peek(dealerCode) || saved.preferences;
    const bins = data.bins || [];
    renderBinLabelBins(bins);
    clearBinLabelSelection(bins.length
      ? 'Select bin(s), then print bin labels directly or click Show Parts to select part labels.'
      : 'No bins found for selected dealer.');
    applyBinLabelPreferences(preferences);
    if (preferences?.selectedPartKeys?.length && selectedMultiValues($('#binLabelBins')).length) {
      await loadBinLabelParts({ restoring: true });
      if (loadVersion !== binLabelLoadVersion) return bins;
      const availableKeys = new Set(state.binLabelParts.map(binLabelPartKey));
      state.binLabelSelectedKeys = new Set(preferences.selectedPartKeys.filter(key => availableKeys.has(key)));
      renderBinLabelParts(state.binLabelParts);
    }
    return bins;
  }

  async function refreshBinLabelBinsAndSelect(dealerCode, binCodes = []) {
    const bins = await loadBinLabelBins(dealerCode);
    const wanted = new Set(binCodes.map(binOptionKey));
    $$('.bin-label-bin-option').forEach((box) => { box.checked = wanted.has(binOptionKey(box.value)); });
    syncBinLabelBinsSelectAllState();
    updateBinLabelBinsButton();
    return bins;
  }

  function renderBinLabelParts(parts = []) {
    const selectedKeys = binLabelSelectedPartKeys();
    state.binLabelParts = parts;
    const filtered = filteredBinLabelParts(parts);
    setText('binLabelPartsCount', `${filtered.length}${filtered.length === parts.length ? '' : ` of ${parts.length}`} parts`);
    const body = $('#binLabelPartsRows');
    if (body) {
      body.innerHTML = filtered.length ? filtered.map(({ part, index }) => {
        const key = binLabelPartKey(part);
        return `
        <tr>
          <td><input class="bin-label-part-check" type="checkbox" value="${escapeHtml(part.partNumber)}" data-index="${escapeHtml(index)}" data-key="${escapeHtml(key)}" ${selectedKeys.has(key) ? 'checked' : ''}></td>
          <td>${escapeHtml(part.binNumber)}</td>
          <td>${partLink(part.partNumber)}</td>
          <td>${escapeHtml(part.partDescription || '')}</td>
          <td>${escapeHtml(part.availableQty || 0)}</td>
        </tr>
      `;
      }).join('') : '<tr><td colspan="5" class="muted">No available parts found for selected bins/search.</td></tr>';
    }
    syncBinLabelSelectAllState();
    setBinLabelMessage(parts.length ? `${parts.length} part(s) loaded. Select part numbers and preview labels.` : 'No available parts found for selected bins.', parts.length ? 'success' : '');
  }

  async function loadBinLabelParts({ restoring = false } = {}) {
    const loadVersion = binLabelLoadVersion;
    const dealerCode = cleanDealerCode($('#binLabelDealer')?.value || currentDealerCode());
    const bins = selectedMultiValues($('#binLabelBins'));
    if (!dealerCode) return toast('Dealer required', 'error');
    if (!bins.length) return toast('Select at least one bin', 'error');
    setText('binLabelPartsCount', 'Loading...');
    if ($('#binLabelPartsRows')) $('#binLabelPartsRows').innerHTML = '<tr><td colspan="5" class="muted">Loading parts...</td></tr>';
    const query = new URLSearchParams({ dealerCode });
    bins.forEach((bin) => query.append('bins', bin));
    const data = await api(`/api/bin-transfer/label-parts?${query.toString()}`);
    if (loadVersion !== binLabelLoadVersion) return;
    state.binLabelSelectedKeys = new Set();
    renderBinLabelParts(data.parts || data.rows || []);
    state.binLabelPreviewItems = [];
    state.binLabelSettings = null;
    if ($('#binLabelPreviewArea')) $('#binLabelPreviewArea').innerHTML = '';
    if ($('#binLabelPrintArea')) $('#binLabelPrintArea').innerHTML = '';
    setText('binLabelPreviewCount', '0 labels');
    if (!restoring) queueBinLabelPreferences();
  }

  function applyBinLabelVariables(node, settings = {}) {
    if (!node) return;
    node.style.setProperty('--bin-label-width', `${settings.labelWidthMm || 70}mm`);
    node.style.setProperty('--bin-label-height', `${settings.labelHeightMm || 28}mm`);
    node.style.setProperty('--bin-label-qr', `${settings.qrSizeMm || 20}mm`);
    node.style.setProperty('--bin-label-part-font', `${settings.partFontSize || 12}pt`);
    node.style.setProperty('--bin-label-bin-font', `${settings.binFontSize || 18}pt`);
    node.style.setProperty('--bin-label-weight', settings.boldText === false ? '700' : '900');
  }

  function binLabelCard(item = {}) {
    return `
      <div class="bin-label-card">
        <img class="bin-label-qr" src="${escapeHtml(item.dataUrl || '')}" alt="">
        <strong class="bin-label-name">${escapeHtml(item.binNumber)}</strong>
      </div>
    `;
  }

  function fitBinLabelNames(node, settings = {}) {
    if (!node) return;
    const context = document.createElement('canvas').getContext('2d');
    if (!context) return;
    const pixelsPerMm = 96 / 25.4;
    // Match the shared card's 2mm padding, 3mm gap and configured QR size.
    const width = Math.max(1, (Number(settings.labelWidthMm || 70) - 4 - 3 - Number(settings.qrSizeMm || 20)) * pixelsPerMm);
    const height = Math.max(1, (Number(settings.labelHeightMm || 28) - 4) * pixelsPerMm);
    const fontSize = Number(settings.binFontSize || 18) * 96 / 72;
    const weight = settings.boldText === false ? '700' : '900';
    context.font = `${weight} ${fontSize}px Arial`;
    node.querySelectorAll('.bin-label-name').forEach((name) => {
      const textWidth = context.measureText(name.textContent).width;
      const scale = Math.min(1, width / Math.max(1, textWidth), height / (fontSize * 1.05));
      name.style.fontSize = `${Math.floor(fontSize * scale * 100) / 100}px`;
    });
  }

  function renderBinLabelPreview(items = [], settings = {}) {
    state.binLabelPreviewItems = items;
    state.binLabelSettings = settings;
    const preview = $('#binLabelPreviewArea');
    const printArea = $('#binLabelPrintArea');
    applyBinLabelVariables(preview, settings);
    applyBinLabelVariables(printArea, settings);
    const html = items.length ? items.map(binLabelCard).join('') : '<div class="muted">Preview will appear here after selecting parts.</div>';
    if (preview) preview.innerHTML = html;
    if (printArea) printArea.innerHTML = items.map(binLabelCard).join('');
    fitBinLabelNames(preview, settings);
    fitBinLabelNames(printArea, settings);
    setText('binLabelPreviewCount', `${items.length} labels`);
  }

  async function previewBinLabels() {
    const dealerCode = cleanDealerCode($('#binLabelDealer')?.value || currentDealerCode());
    const bins = selectedMultiValues($('#binLabelBins'));
    const selectedItems = selectedBinLabelParts();
    if (!dealerCode) throw new Error('Dealer required');
    if (!bins.length) throw new Error('Select at least one bin');
    const settings = binLabelSettingsFromForm();
    setBinLabelMessage('Preparing label preview...');
    const data = await api('/api/bin-transfer/labels/preview', {
      method: 'POST',
      body: { dealerCode, bins, selectedItems, ...settings }
    });
    renderBinLabelPreview(data.items || [], data.settings || settings);
    setBinLabelMessage(`${data.count || (data.items || []).length} ${selectedItems.length ? 'label(s)' : 'bin label(s)'} ready for print.`, 'success');
    $('#binLabelPreviewArea')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return data;
  }

  async function printBinLabels() {
    const data = await previewBinLabels();
    const items = data.items || [];
    const settings = data.settings || binLabelSettingsFromForm();
    if (!items.length) throw new Error('No labels selected for print');
    const dealerCode = cleanDealerCode($('#binLabelDealer')?.value || currentDealerCode());
    await api('/api/bin-transfer/labels/log', {
      method: 'POST',
      body: { dealerCode, items, settings, deviceId: state.deviceId }
    });
    const existingSheet = $('#binLabelPrintSheet');
    if (existingSheet) existingSheet.remove();
    const existingStyle = $('#binLabelPrintStyle');
    if (existingStyle) existingStyle.remove();
    const printStyle = document.createElement('style');
    printStyle.id = 'binLabelPrintStyle';
    printStyle.textContent = `
      @media print {
        @page { size: A4 portrait; margin: 8mm; }
        body.print-bin-labels { margin: 0 !important; background: #fff !important; }
        body.print-bin-labels > *:not(#binLabelPrintSheet) { display: none !important; }
        body.print-bin-labels #binLabelPrintSheet {
          display: grid !important;
          grid-template-columns: repeat(auto-fill, var(--bin-label-width));
          gap: 3mm;
          align-items: start;
          justify-content: start;
          width: 100%;
          padding: 0;
          background: #fff !important;
        }
        body.print-bin-labels #binLabelPrintSheet .bin-label-card {
          border: 0 !important;
          border-radius: 0 !important;
          box-shadow: none !important;
        }
        body.print-bin-labels #binLabelPrintSheet a,
        body.print-bin-labels #binLabelPrintSheet .enterprise-link,
        body.print-bin-labels #binLabelPrintSheet .table-link {
          color: #020617 !important;
          text-decoration: none !important;
        }
      }
    `;
    const printSheet = document.createElement('div');
    printSheet.id = 'binLabelPrintSheet';
    printSheet.className = 'bin-label-print-area';
    printSheet.innerHTML = items.map(binLabelCard).join('');
    applyBinLabelVariables(printSheet, settings);
    fitBinLabelNames(printSheet, settings);
    document.head.appendChild(printStyle);
    document.body.appendChild(printSheet);
    const cleanupPrintSheet = () => {
      document.body.classList.remove('print-bin-labels');
      printSheet.remove();
      printStyle.remove();
      window.removeEventListener('afterprint', cleanupPrintSheet);
    };
    window.addEventListener('afterprint', cleanupPrintSheet);
    document.body.classList.add('print-bin-labels');
    void printSheet.offsetHeight;
    window.print();
    setBinLabelMessage('Print log saved.', 'success');
  }

  async function exportBinLabelLog() {
    const dealerCode = cleanDealerCode($('#binLabelDealer')?.value || currentDealerCode());
    const query = new URLSearchParams({ format: 'excel' });
    if (dealerCode) query.set('dealerCode', dealerCode);
    await downloadGet(`/api/bin-transfer/labels/logs?${query.toString()}`, 'Daksh_Bin_Label_Print_Log.xlsx');
  }

  function scannerIcon(device = {}) {
    const method = String(device.connectionMethod || device.deviceType || '').toLowerCase();
    if (/usb/.test(method)) return 'USB';
    if (/pda|android/.test(method)) return 'PDA';
    if (/camera/.test(method)) return 'CAM';
    if (/qr/.test(method)) return 'QR';
    return 'WiFi';
  }

  function scannerStatusClass(device = {}) {
    const health = String(device.healthStatus || '').toLowerCase();
    if (device.status !== 'online' || health === 'offline' || health === 'error') return 'red-dot';
    if (health === 'warning' || health === 'low-battery' || Number(device.connectionQuality || 0) < 50) return 'orange-dot';
    return 'green-dot';
  }

  function renderScannerNetworkSummary(data = {}) {
    const node = $('#scannerNetworkSummary');
    if (!node) return;
    const remoteReady = Boolean(state.serverInfo?.remoteUrl || data.remoteUrl);
    const items = [
      ['Local server', state.serverInfo?.ready === false ? 'Unavailable' : 'Reachable', state.serverInfo?.ready === false ? 'bad' : 'good'],
      ['Mobile API', data.mobileSyncEnabled === false ? 'Unavailable' : 'Healthy', data.mobileSyncEnabled === false ? 'warn' : 'good'],
      ['Realtime sync', data.serverStatus === 'offline' ? 'Disconnected' : 'Connected', data.serverStatus === 'offline' ? 'bad' : 'good'],
      ['Remote access', remoteReady ? 'Configured' : 'Not configured', remoteReady ? 'good' : 'warn']
    ];
    node.innerHTML = items.map(([label, value, tone]) => `
      <div class="device-health-row"><span>${escapeHtml(label)}</span><strong class="${tone}">${escapeHtml(value)}</strong></div>
    `).join('');
  }

  function deviceControlRows(devices = []) {
    const query = String($('#deviceWorkspaceSearch')?.value || '').trim().toLowerCase();
    const filter = state.deviceControlFilter || 'all';
    return devices.filter((device) => {
      const online = device.status === 'online';
      if (filter === 'online' && !online) return false;
      if (filter === 'offline' && online) return false;
      return !query || [device.deviceName, device.deviceId, device.userName, device.staffName, device.loginId, device.userId]
        .some((value) => String(value || '').toLowerCase().includes(query));
    });
  }

  function bindDeviceControlTabs() {
    $$('.device-control-tab').forEach((button) => {
      button.onclick = () => {
        const selected = button.dataset.deviceTab;
        $$('.device-control-tab').forEach((item) => {
          const active = item === button;
          item.classList.toggle('active', active);
          item.setAttribute('aria-selected', String(active));
        });
        $$('[data-device-panel]').forEach((panel) => {
          panel.hidden = !String(panel.dataset.devicePanel || '').split(' ').includes(selected);
        });
      };
    });
    $$('[data-device-tab-shortcut]').forEach((button) => {
      button.onclick = () => {
        const target = $(`.device-control-tab[data-device-tab="${button.dataset.deviceTabShortcut}"]`);
        target?.click();
      };
    });
  }

  async function loadScannerLogs(deviceId = '') {
    const target = $('#scannerLogRows');
    if (!target) return;
    const query = new URLSearchParams({ limit: '30' });
    if (deviceId) query.set('deviceId', deviceId);
    const data = await api(`/api/scanner-network/logs?${query.toString()}`);
    const rows = data.logs || [];
    target.innerHTML = rows.length ? `
      <div class="table-wrap compact-table">
        <table>
          <thead><tr><th>Time</th><th>Device</th><th>Event</th><th>Message</th><th>Part</th><th>Quality</th></tr></thead>
          <tbody>
            ${rows.map((log) => `
              <tr>
                <td>${escapeHtml(compactDateTime(log.createdAt))}</td>
                <td>${deviceLink(log.deviceId)}</td>
                <td>${escapeHtml(log.event || '-')}</td>
                <td>${escapeHtml(log.message || '-')}</td>
                <td>${partLink(log.partNumber)}</td>
                <td>${escapeHtml(log.connectionQuality ?? '-')}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    ` : '<div class="muted">No scanner logs yet.</div>';
  }

  function isAdmin() {
    return Boolean(state.user && ['admin', 'super_admin'].includes(normalizeUiRole(state.user.role)));
  }

  async function autoDetectScanners() {
    const data = await api('/api/scanner-network/discover');
    updateScannerStatusBar({
      activeScannerCount: Array.isArray(data.knownDevices) ? data.knownDevices.length : 0,
      connectedDevices: Array.isArray(data.knownDevices) ? data.knownDevices.length : state.activeDeviceCount,
      offlineDevices: data.offlineDevices || 0,
      wifiOnline: true,
      at: new Date()
    });
    setText('networkDebugText', `Mobile discovery active at ${data.serverUrl}. ${data.knownDevices?.length || 0} known mobile/network device(s).`);
    addConnectionLog('Mobile/network auto discovery completed', 'success');
    toast('Mobile/network discovery completed');
    await loadDevices();
  }

  async function manualIpConnect() {
    const value = String($('#manualScannerIp')?.value || '').trim();
    if (!value) return toast('Enter mobile/API device IP or URL', 'error');
    const normalizedUrl = /^https?:\/\//i.test(value) ? value : `http://${value}`;
    const deviceId = `MANUAL-${normalizedUrl.replace(/^https?:\/\//i, '').replace(/[^a-z0-9]+/gi, '-').toUpperCase()}`;
    await api('/api/scanner-network/connect', {
      method: 'POST',
      body: {
        deviceId,
        deviceName: 'Manual IP Mobile/API Device',
        model: normalizedUrl,
        deviceType: 'wifi_scanner',
        connectionMethod: 'manual_ip',
        serverUrl: state.serverInfo ? state.serverInfo.serverUrl : '',
        capabilities: ['manual-ip', 'rest-sync']
      }
    });
    addConnectionLog(`Manual mobile/API device connected: ${normalizedUrl}`, 'success');
    toast('Manual mobile/API device connection saved');
    await loadDevices();
  }

  async function loadDevices() {
    const data = await api('/api/devices');
    const activeCount = Number(data.activeCount || 0);
    const activeScannerCount = Number(data.activeScannerCount ?? activeCount);
    state.activeDeviceCount = activeCount;
    setLivePill('deviceCount', `Devices: ${activeCount} Online`, activeCount > 0);
    setLivePill('syncDeviceCount', `${activeCount} active`, activeCount > 0);
    updateScannerStatusBar(data);
    renderScannerNetworkSummary(data);
    if (data.activeAudit) {
      state.activeAudit = data.activeAudit;
    } else if (data.mobileSyncEnabled === false) {
      state.activeAudit = null;
    }
    updateActiveAuditUi();
    const connected = data.devices || [];
    const oldDevices = data.oldDevices || [];
    const allDevices = [...connected, ...oldDevices];
    state.deviceControlDevices = allDevices;
    const onlineDevices = allDevices.filter((device) => device.status === 'online');
    const pending = allDevices.reduce((total, device) => total + Number(device.pendingCount || 0), 0);
    setText('deviceOnlineCount', onlineDevices.length);
    setText('deviceOfflineCount', Math.max(0, allDevices.length - onlineDevices.length));
    setText('devicePendingCount', pending);
    setText('deviceSyncHealth', data.mobileSyncEnabled === false ? 'Unavailable' : pending ? 'Pending uploads' : 'Healthy');
    setText('deviceWorkspaceFooter', `${allDevices.length} device${allDevices.length === 1 ? '' : 's'}  •  ${onlineDevices.length} connected`);
    const visible = deviceControlRows(connected);
    $('#deviceRows').innerHTML = visible.length ? visible.map((device) => `
      <tr><td><strong>${scannerLink(device)}</strong><small>${escapeHtml(device.deviceId || '—')}</small></td><td>${escapeHtml(device.userName || device.staffName || device.loginId || device.userId || '—')}</td><td><span class="device-status ${device.status === 'online' ? 'online' : 'offline'}">${escapeHtml(device.status === 'online' ? 'Online' : 'Offline')}</span></td><td>${device.batteryPercent === undefined || device.batteryPercent === null ? '—' : `${escapeHtml(device.batteryPercent)}%`}</td><td>${escapeHtml(device.pendingCount || 0)}</td><td>${escapeHtml(dateTime(device.lastSeen) || '—')}</td><td class="device-table-actions"><button class="btn light viewScannerLogs" data-id="${escapeHtml(device.deviceId)}" type="button">Details</button><button class="btn light admin-only forceReconnectDevice ${isAdmin() ? '' : 'hidden'}" data-id="${escapeHtml(device.deviceId)}" type="button">Reconnect</button><button class="btn danger-soft admin-only disconnectDevice ${isAdmin() ? '' : 'hidden'}" data-id="${escapeHtml(device.deviceId)}" type="button">Disconnect</button></td></tr>
    `).join('') : '<tr><td colspan="7" class="muted">No connected devices match this view. Pair a device or check Offline devices & logs.</td></tr>';
    const syncRows = $('#syncDeviceRows');
    if (syncRows) {
      syncRows.innerHTML = connected.map((device) => `
        <tr>
          <td>${deviceLink(device.deviceId)}</td>
          <td>${scannerLink(device)}</td>
          <td>${escapeHtml(device.userName || device.staffName || device.loginId || device.userId || '-')}</td>
          <td>${escapeHtml(device.dealerName || device.dealerCode || '-')}</td>
          <td>${escapeHtml(dateTime(device.lastSeen))}</td>
          <td>${escapeHtml(dateTime(device.lastSyncTime) || 'Never')}</td>
          <td>${escapeHtml(device.pendingCount || 0)}</td>
          <td><span class="${scannerStatusClass(device) === 'green-dot' ? 'status-ok' : 'status-warn'}">${escapeHtml(device.healthStatus || 'Online')}</span></td>
          <td><button class="btn danger-soft admin-only disconnectDevice ${isAdmin() ? '' : 'hidden'}" data-id="${escapeHtml(device.deviceId)}" type="button">Disconnect</button></td>
        </tr>
      `).join('');
    }
    const oldRows = $('#oldDeviceRows');
    if (oldRows) {
      oldRows.innerHTML = oldDevices.length ? oldDevices.map((device) => `
        <tr>
          <td>${scannerLink(device)}</td>
          <td>${escapeHtml(device.lastDealerName || device.dealerName || device.lastDealer || device.dealerCode || '-')}</td>
          <td>${escapeHtml(dateTime(device.lastSeen))}</td>
          <td>${escapeHtml(dateTime(device.lastSyncTime) || 'Never')}</td>
          <td><span class="status-warn">${escapeHtml(device.status || 'offline')}</span></td>
          <td><button class="btn danger-soft admin-only clearOfflineDevice ${isAdmin() ? '' : 'hidden'}" data-id="${escapeHtml(device.deviceId)}" type="button">Clear</button></td>
        </tr>
      `).join('') : '<tr><td colspan="6" class="muted">No disconnected devices.</td></tr>';
    }
    $$('.disconnectDevice').forEach((button) => {
      button.addEventListener('click', async () => {
        await api('/api/scanner-network/disconnect', { method: 'POST', body: { deviceId: button.dataset.id } });
        button.closest('.device-card, tr')?.remove();
        addConnectionLog('Device disconnected', 'warning');
        toast('Device disconnected');
        await loadDevices();
      });
    });
    $$('.clearOfflineDevice').forEach((button) => {
      button.addEventListener('click', async () => {
        if (!window.confirm('Clear this offline device from the workspace? Inventory and audit history will remain.')) return;
        await api('/api/devices/remove-offline', { method: 'POST', body: { deviceId: button.dataset.id } });
        toast('Offline device cleared');
        await loadDevices();
      });
    });
    $$('.forceReconnectDevice').forEach((button) => {
      button.addEventListener('click', async () => {
        await api('/api/scanner-network/reconnect', { method: 'POST', body: { deviceId: button.dataset.id } });
        addConnectionLog('Force reconnect requested', 'warning');
        toast('Reconnect requested');
        await loadDevices();
      });
    });
    $$('.removeDevice, .removePermanentDevice').forEach((button) => {
      button.addEventListener('click', async () => {
        const permanent = button.classList.contains('removePermanentDevice');
        await api('/api/scanner-network/remove', { method: 'POST', body: { deviceId: button.dataset.id, permanent } });
        addConnectionLog(permanent ? 'Old device removed permanently' : 'Device removed', 'warning');
        toast(permanent ? 'Device removed permanently' : 'Device removed');
        await loadDevices();
      });
    });
    $$('.renameScanner').forEach((button) => {
      button.addEventListener('click', async () => {
        const deviceName = window.prompt('Scanner name', button.dataset.name || '');
        if (!deviceName) return;
        await api('/api/scanner-network/rename', { method: 'POST', body: { deviceId: button.dataset.id, deviceName } });
        toast('Scanner renamed');
        await loadDevices();
      });
    });
    $$('.priorityScanner').forEach((button) => {
      button.addEventListener('click', async () => {
        const priority = window.prompt('Scanner priority', button.dataset.priority || '0');
        if (priority === null) return;
        await api('/api/scanner-network/priority', { method: 'POST', body: { deviceId: button.dataset.id, priority } });
        toast('Scanner priority updated');
        await loadDevices();
      });
    });
    $$('.blockMobileDevice').forEach((button) => {
      button.addEventListener('click', async () => {
        const block = button.dataset.block === 'true';
        await api('/api/admin/mobile-device/block', { method: 'POST', body: { deviceId: button.dataset.id, block } });
        toast(block ? 'Mobile device blocked' : 'Mobile device approved');
        await loadDevices();
      });
    });
    $$('.forceLogoutMobileDevice').forEach((button) => {
      button.addEventListener('click', async () => {
        await api('/api/admin/mobile-device/force-logout', { method: 'POST', body: { deviceId: button.dataset.id } });
        toast('Force logout sent');
        await loadDevices();
      });
    });
    $$('.messageMobileDevice').forEach((button) => {
      button.addEventListener('click', async () => {
        const message = window.prompt('Message to mobile device');
        if (!message) return;
        await api('/api/admin/mobile-device/message', { method: 'POST', body: { deviceId: button.dataset.id, message } });
        toast('Message sent');
      });
    });
    $$('.viewScannerLogs').forEach((button) => {
      button.addEventListener('click', () => loadScannerLogs(button.dataset.id).catch((error) => toast(error.message, 'error')));
    });
    loadScannerLogs().catch(() => null);
  }

  function confirmPermanentDelete() {
    return window.confirm('Are you sure? This will permanently delete selected dealer data.');
  }

  async function deleteDealerScope(scope) {
    const code = cleanDealerCode($('#cleanupDealerCode')?.value || '');
    if (!code) {
      toast('Select dealer first', 'error');
      return;
    }
    if (!confirmPermanentDelete()) return;
    const data = await api(`/api/admin/dealer/${encodeURIComponent(code)}/${scope}`, { method: 'DELETE', body: {} });
    toast(`Deleted: scans ${data.scansDeleted || 0}, master ${data.masterPartsDeleted || 0}, bins ${data.binsDeleted || 0}, dealers ${data.dealersDeleted || 0}`);
    await refreshAll();
  }

  async function deleteCleanupScope() {
    const criteria = cleanupCriteriaFromForm();
    const scope = String(criteria.cleanupScope || '').trim();
    const code = cleanDealerCode(criteria.dealerCode || '');
    if (!scope) {
      toast('Select delete scope first', 'error');
      return;
    }
    if (scope === 'selected-dealer-data' && !code) {
      toast('Select dealer first', 'error');
      return;
    }
    if (!(await confirmDeleteAction(DELETE_CONFIRM_TEXT))) return;
    const deleteDetails = lastDeleteDetails();
    const data = await api('/api/admin/cleanup-delete', {
      method: 'POST',
      body: { scope, dealerCode: code }
    });
    toast(`Cleanup done: scans ${data.scansDeleted || 0}, verification ${data.verificationDeleted || 0}, bins ${data.binsDeleted || 0}`);
    await refreshAll();
  }

  function clearLocalDealerData() {
    localStorage.removeItem(scopedStorageKey(SYNC_QUEUE_KEY));
    localStorage.removeItem(scopedStorageKey(SYNC_LOG_KEY));
    localStorage.removeItem(scopedStorageKey(LAST_SYNC_KEY));
    renderSyncQueue();
    renderSyncLog();
    toast('Local sync storage cleared');
  }

  function formatBytes(value) {
    const bytes = Number(value || 0);
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  function auditBackupQuery() {
    const params = new URLSearchParams();
    const form = $('#auditBackupFilters');
    if (!form) return params;
    Object.entries(formObject(form)).forEach(([key, value]) => {
      if (String(value || '').trim()) params.set(key, String(value).trim());
    });
    return params;
  }

  function setAuditBackupMessage(message = '', type = '') {
    const box = $('#auditBackupMessage');
    if (!box) return;
    box.className = `form-message ${type}`.trim();
    box.textContent = message;
  }

  function archiveStatusBadge(status) {
    const normalized = String(status || '').toLowerCase();
    const cls = normalized === 'valid' ? 'success' : 'error';
    return `<span class="pill ${cls}">${escapeHtml(status || 'unknown')}</span>`;
  }

  function renderAuditBackups() {
    const rows = state.auditBackups || [];
    const tbody = $('#auditBackupRows');
    if (!tbody) return;
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="muted">No backup archives found in Audit Data.</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map((archive) => `
      <tr>
        <td>${escapeHtml(archive.dealerCode || '-')}</td>
        <td>${escapeHtml(archive.dealerName || '-')}</td>
        <td>${escapeHtml(archive.auditDate ? String(archive.auditDate).slice(0, 10) : '-')}</td>
        <td>${escapeHtml(formatBytes(archive.backupSize))}</td>
        <td>${escapeHtml(archive.createdBy || '-')}</td>
        <td>${escapeHtml(archive.totalScans || 0)}</td>
        <td>${archiveStatusBadge(archive.backupStatus)}${archive.existingDealer ? '<span class="pill">Dealer exists</span>' : ''}</td>
        <td>
          <div class="archive-row-actions"> <button class="btn light preview-audit-backup" data-id="${escapeHtml(archive.archiveId)}" type="button">Preview Backup</button> <button class="btn primary restore-audit-backup" data-id="${
        escapeHtml(archive.archiveId)
      }" type="button" ${archive.backupStatus !== 'valid' ? 'disabled' : ''}>Restore Audit</button> <button class="btn light download-audit-backup" data-id="${escapeHtml(archive.archiveId)}" type="button">Download Backup</button>
            <button class="btn danger-soft remove-audit-backup" data-id="${escapeHtml(archive.archiveId)}" type="button">Delete Backup Permanently</button> 
          </div>
        </td>
      </tr>
    `).join('');
  }

  async function loadAuditBackups() {
    const params = auditBackupQuery();
    const data = await api(`/api/audit-backup/list${params.toString() ? `?${params}` : ''}`);
    state.auditBackups = data.archives || [];
    renderAuditBackups();
    setAuditBackupMessage(`Loaded ${state.auditBackups.length} backup archive${state.auditBackups.length === 1 ? '' : 's'} from ${data.archiveDir || 'Audit Data'}.`, 'success');
  }

  function setAuditRestoreProgress(progress = {}) {
    const percent = Math.max(0, Math.min(100, Number(progress.percent || 0)));
    const bar = $('#auditRestoreProgressBar');
    if (bar) bar.style.width = `${percent}%`;
    setText('auditRestoreProgressText', `${progress.status || 'Idle'}${percent ? ` | ${percent}%` : ''}`);
    const logs = $('#auditRestoreLogs');
    if (logs) logs.textContent = (progress.logs || []).join('\n') || 'No restore running.';
    const active = ['started', 'running', 'cancelling'].includes(String(progress.status || '').toLowerCase());
    if ($('#cancelAuditRestoreBtn')) $('#cancelAuditRestoreBtn').disabled = !active || !state.auditRestoreSessionId;
  }

  function stopAuditRestorePoll() {
    if (state.auditRestorePollTimer) clearInterval(state.auditRestorePollTimer);
    state.auditRestorePollTimer = null;
  }

  function startAuditRestorePoll(sessionId) {
    state.auditRestoreSessionId = sessionId;
    stopAuditRestorePoll();
    state.auditRestorePollTimer = setInterval(async () => {
      try {
        const data = await api(`/api/audit-backup/progress/${encodeURIComponent(sessionId)}`);
        setAuditRestoreProgress(data.progress || {});
        const status = String(data.progress?.status || '').toLowerCase();
        if (['completed', 'failed', 'cancelled', 'unknown'].includes(status)) stopAuditRestorePoll();
      } catch (error) {
        console.warn('Restore progress poll failed', error);
      }
    }, 900);
  }

  async function previewAuditBackup(archiveId) {
    const data = await api(`/api/audit-backup/preview?archiveId=${encodeURIComponent(archiveId)}`);
    const archive = data.archive || {};
    setAuditRestoreProgress({
      status: 'preview',
      percent: 0,
      logs: [
        `Archive: ${archive.archiveId}`,
        `Dealer: ${archive.dealerCode || '-'} ${archive.dealerName || ''}`,
        `Audit: ${archive.auditId || '-'} | Date: ${archive.auditDate || '-'}`,
        `Backup size: ${formatBytes(archive.backupSize)} | Total scans: ${archive.totalScans || 0}`,
        `Existing active scan duplicates: ${archive.duplicates?.existingScans || 0}`,
        `Counts: ${JSON.stringify(archive.counts || {})}`
      ]
    });
    toast('Backup preview loaded');
  }

  async function restoreAuditBackup(archiveId) {
    const restoreType = $('#auditRestoreType')?.value || 'complete';
    const restoreMode = $('#auditRestoreMode')?.value || 'merge';
    if (!window.confirm('This will restore archived audit data back into active database.\nDo you want to continue?')) return;
    const archive = state.auditBackups.find((item) => item.archiveId === archiveId);
    if (archive?.existingDealer) {
      const labels = { merge: 'Merge Data', replace: 'Replace Existing', 'new-audit-session': 'Create New Audit Session' };
      if (!window.confirm(`Dealer ${archive.dealerCode} already exists.\nSelected action: ${labels[restoreMode] || restoreMode}.\nContinue?`)) return;
    }
    const sessionId = `RESTORE-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setAuditRestoreProgress({ status: 'started', percent: 1, logs: ['Restore request submitted...'] });
    startAuditRestorePoll(sessionId);
    try {
      const data = await api('/api/audit-backup/restore', {
        method: 'POST',
        body: {
          archiveId,
          restoreType,
          restoreMode,
          restoreSessionId: sessionId
        }
      });
      setAuditRestoreProgress({
        status: 'completed',
        percent: 100,
        logs: [`Restore completed. Total records restored: ${data.totalRecordsRestored || 0}`, `Counts: ${JSON.stringify(data.restored || {})}`]
      });
      toast(data.message || 'Audit restored');
      state.reportCache.clear();
      queueRealtimeReportRefresh('audit restore');
      await refreshAll();
      await loadAuditBackups();
    } catch (error) {
      setAuditRestoreProgress({ status: 'failed', percent: 100, logs: [error.message || 'Restore failed'] });
      toast(error.message, 'error');
    } finally {
      stopAuditRestorePoll();
      if ($('#cancelAuditRestoreBtn')) $('#cancelAuditRestoreBtn').disabled = true;
    }
  }

  async function removeAuditBackup(archiveId) {
    if (!window.confirm('Delete this backup permanently? This cannot be undone.')) return;
    const data = await api(`/api/audit-backup/remove?archiveId=${encodeURIComponent(archiveId)}`, { method: 'DELETE', body: {} });
    toast(data.message || 'Backup removed');
    await loadAuditBackups();
  }

  async function cancelAuditRestore() {
    if (!state.auditRestoreSessionId) return;
    const data = await api(`/api/audit-backup/cancel/${encodeURIComponent(state.auditRestoreSessionId)}`, { method: 'POST', body: {} });
    toast(data.message || 'Restore cancel requested');
  }

  const DELETE_CONFIRM_TEXT = 'Are you sure you want to delete this data? This action cannot be undone.';

  function selectedScanIds() {
    return $$('.scan-history-checkbox:checked').map((box) => cleanId(box.value)).filter(Boolean);
  }

  async function selectedScanIdsForDelete() {
    if (!state.scanHistorySelectAllMatching) return selectedScanIds();

    // Fetch only stable IDs. The regular history endpoint also runs dashboard
    // totals, inventory summaries and master lookups, none of which deletion
    // needs. Finish the read before deleting so offset pagination cannot skip
    // rows as pages shrink.
    const params = scanHistoryQueryParams();
    params.set('page', '1');
    params.set('limit', '1000');
    params.set('idsOnly', 'true');
    const firstPage = await api(`/api/scans/history?${params.toString()}`);
    const pages = Math.max(1, Number(firstPage.pagination?.totalPages || 1));
    const ids = [...(firstPage.ids || [])];
    const pageNumbers = Array.from({ length: Math.max(0, pages - 1) }, (_, index) => index + 2);
    for (let start = 0; start < pageNumbers.length; start += 3) {
      const batch = pageNumbers.slice(start, start + 3);
      const responses = await Promise.all(batch.map((page) => {
        const pageParams = new URLSearchParams(params);
        pageParams.set('page', String(page));
        return api(`/api/scans/history?${pageParams.toString()}`);
      }));
      responses.forEach((response) => ids.push(...(response.ids || [])));
    }
    return Array.from(new Set(ids.map(cleanId).filter(Boolean)));
  }

  function cleanupCriteriaFromForm() {
    const form = $('#adminCleanupForm');
    return form ? formObject(form) : {};
  }

  function removeLocalMatching(criteria = {}) {
    const partNumbers = new Set(String(criteria.parts || criteria.partNumbers || criteria.partNumber || '')
      .split(/[\n,;]+/).map((part) => part.trim().toUpperCase().replace(/\s+/g, '')).filter(Boolean));
    const dealerCode = cleanDealerCode(criteria.dealerCode || '');
    const from = criteria.fromDate ? new Date(criteria.fromDate) : null;
    const to = criteria.toDate ? new Date(criteria.toDate) : null;
    if (to && !Number.isNaN(to.getTime())) to.setHours(23, 59, 59, 999);

    const matches = (record = {}) => {
      const recordPart = String(record.normalizedPartNumber || record.partNumber || record.part || '').trim().toUpperCase().replace(/\s+/g, '');
      const recordDealer = cleanDealerCode(record.dealerCode || record.dealer || '');
      const recordTime = new Date(record.timestamp || record.time || record.createdAt || Date.now());
      if (partNumbers.size && !partNumbers.has(recordPart)) return false;
      if (dealerCode && recordDealer !== dealerCode) return false;
      if (from && !Number.isNaN(from.getTime()) && recordTime < from) return false;
      if (to && !Number.isNaN(to.getTime()) && recordTime > to) return false;
      return Boolean(partNumbers.size || dealerCode || criteria.fromDate || criteria.toDate);
    };

    const beforeQueue = getSyncQueue();
    const beforeLog = getSyncLog();
    const queue = beforeQueue.filter((record) => !matches(record));
    const log = beforeLog.filter((record) => !matches(record));
    saveSyncQueue(queue);
    writeJsonStorage(scopedStorageKey(SYNC_LOG_KEY), log);
    renderSyncLog();
    return { localQueueDeleted: beforeQueue.length - queue.length, localLogDeleted: beforeLog.length - log.length };
  }

  async function refreshAfterDelete() {
    queueReconciliationRefresh('delete');
    markReportsStale('delete', { autoRefresh: false });
    await Promise.allSettled([loadScanHistory(), loadDealers(), loadCategories(), loadSyncStatus()]);
  }

  async function saveEditedScan(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const message = $('#scanEditMessage');
    const scanId = String(form.elements.scanId.value || '').trim();
    let scanIdentity = {};
    if (form.dataset?.scanIdentity) {
      try {
        scanIdentity = JSON.parse(form.dataset.scanIdentity);
      } catch (error) {
        scanIdentity = {};
      }
    }
    const quantity = Number(form.elements.quantity.value);
    const scanType = String(form.elements.scanType.value || '').trim().toUpperCase();
    const binLocation = scanType === 'FITTED' ? '' : cleanDealerCode(form.elements.binLocation.value || '');
    const reason = clean(form.elements.reason?.value || '');
    const remarks = clean(form.elements.remarks?.value || '');
    if (!scanId) throw new Error('Scan record not found');
    if (!String(form.elements.partNumber.value || '').trim()) throw new Error('Part number is required');
    if (!(quantity > 0)) throw new Error('Quantity must be greater than zero');
    if (['INWARD', 'OUTWARD', 'DAMAGE'].includes(scanType) && !binLocation) throw new Error('Bin location is required');
    if (!reason) throw new Error('Select a modification reason');
    if (reason.toLowerCase() === 'other' && !remarks) throw new Error('Remarks are required when the reason is Other');
    if (message) {
      message.className = 'form-message loading';
      message.textContent = 'Saving changes...';
    }
    const data = await api(`/api/scans/${encodeURIComponent(scanId)}/details`, {
      method: 'PATCH',
      body: {
        partNumber: normalizePartText(form.elements.partNumber.value),
        quantity,
        binLocation,
        scanType,
        reason,
        remarks,
        scanIdentity: JSON.stringify(scanIdentity || {}),
        deviceId: ensureDeviceId()
      }
    });
    closeScanEditModal();
    toast(data.message || 'Part details updated');
    if (data.scan) {
      prependScanHistory(data.scan);
      markReportsStale('scan details update', { autoRefresh: false });
    }
    queueDashboardRefresh(250);
    await loadScanHistory();
  }

  async function deleteSingleScan(scanId) {
    const id = String(scanId || '').trim();
    if (!id) {
      toast('Select a scan first', 'error');
      return;
    }
    if (!(await confirmDeleteAction('Are you sure you want to delete this scan?'))) return;
    const deleteDetails = lastDeleteDetails();
    const scan = scanHistoryRecord(id) || scanHistoryDeleteReference(id);
    try {
      await api(`/api/scans/${encodeURIComponent(id)}`, { method: 'DELETE', body: { ...deleteDetails, dealerCode: scan.dealerCode, auditId: scan.auditId } });
    } catch (error) {
      throw deleteFailureError(error);
    }
    removeScanHistoryRecords([scan]);
    toast('Scan deleted');
    await refreshAfterDelete();
  }

  async function deletePartScansByNumber(partNumber, options = {}) {
    const part = normalizePartText(partNumber || '');
    if (!part) {
      toast('Part number is not available', 'error');
      return;
    }
    const dealerCode = cleanDealerCode(options.dealerCode || currentDealerCode() || '');
    if (!dealerCode) {
      toast('Select a dealer first', 'error');
      return;
    }
    if (!(await confirmDeleteAction(`Are you sure you want to delete all scans for part ${part}?`))) return;
    const deleteDetails = lastDeleteDetails();
    const payload = {
      dealerCode,
      parts: part,
      deleteType: 'single-part',
      ...deleteDetails
    };
    if (options.auditId) payload.auditId = String(options.auditId).trim();
    let data;
    try {
      data = await api('/api/admin/scans/delete-by-parts', { method: 'POST', body: payload });
    } catch (error) {
      throw deleteFailureError(error);
    }
    toast(`Part deleted: ${data.deletedCount || 0} scan(s) removed`);
    queueDashboardRefresh(250);
    if (state.reportHasRun && activeReportType()) {
      loadReport({ forceRefresh: true, showLoading: false }).catch(() => undefined);
    }
    await refreshAfterDelete();
  }

  async function deleteSelectedScans() {
    const button = $('#scanHistoryDeleteSelectedBtn');
    const previousLabel = button?.textContent || '';
    const wasDisabled = Boolean(button?.disabled);
    let totalSelected = 0;
    let deletedCount = 0;
    try {
      if (button) {
        button.disabled = true;
        button.textContent = state.scanHistorySelectAllMatching ? 'Loading scan IDs…' : 'Preparing…';
      }
      const ids = await selectedScanIdsForDelete();
      totalSelected = ids.length;
      if (!ids.length) {
        toast('Select scans first', 'error');
        return;
      }
      const scope = state.scanHistorySelectAllMatching ? `all ${ids.length} matching scans` : `${ids.length} selected scan(s)`;
      if (!(await confirmDeleteAction(`Are you sure you want to delete ${scope}?`))) return;
      const deleteDetails = lastDeleteDetails();
      const scans = ids.map((id) => scanHistoryRecord(id) || scanHistoryDeleteReference(id));
      if (button) button.textContent = `Deleting ${ids.length.toLocaleString()} scans on server…`;
      const result = await api('/api/admin/scans/delete-selected', {
        method: 'POST', body: { ids, ...deleteDetails }
      });
      deletedCount = Number(result.deletedCount || 0);
      state.scanHistorySelectAllMatching = false;
      removeScanHistoryRecords(scans);
      toast(`${deletedCount} scan(s) deleted`);
      await refreshAfterDelete();
    } catch (error) {
      const failure = deleteFailureError(error);
      if (deletedCount) failure.message = `Deleted ${deletedCount} of ${totalSelected} selected scans before the next batch failed. ${failure.message} Retry to process the remaining matches.`;
      throw failure;
    } finally {
      if (button) {
        button.disabled = wasDisabled;
        button.textContent = previousLabel;
      }
    }
  }

  async function cleanUnknownParts(criteria = {}) {
    if (!(await confirmDeleteAction('Are you sure you want to delete unknown part scans?'))) return;
    const deleteDetails = lastDeleteDetails();
    try {
      await api('/api/admin/cleanup-unknown-parts', { method: 'POST', body: { ...criteria, ...deleteDetails } });
    } catch (error) {
      throw deleteFailureError(error);
    }
    removeLocalMatching(criteria);
    toast('Unknown part scans deleted');
    await refreshAfterDelete();
  }

  async function deleteByDealerCode(code) {
    const dealer = cleanDealerCode(code || cleanupCriteriaFromForm().dealerCode || window.prompt('Dealer Code') || '');
    if (!dealer) {
      toast('Dealer code is required', 'error');
      return;
    }
    if (!(await confirmDeleteAction(`Are you sure you want to delete all scans for dealer ${dealer}?`))) return;
    const deleteDetails = lastDeleteDetails();
    try {
      await api(`/api/admin/dealer/${encodeURIComponent(dealer)}/scans`, { method: 'DELETE', body: deleteDetails });
    } catch (error) {
      throw deleteFailureError(error);
    }
    removeLocalMatching({ dealerCode: dealer });
    toast('Dealer scan data deleted');
    await refreshAfterDelete();
  }

  async function runCleanupAction(action) {
    const criteria = cleanupCriteriaFromForm();
    const source = String(criteria.dataSource || 'server').toLowerCase();
    const runLocal = source === 'local' || source === 'both';
    const runServer = source === 'server' || source === 'both';
    if (!window.confirm(DELETE_CONFIRM_TEXT)) return;
    let localResult = { localQueueDeleted: 0, localLogDeleted: 0 };
    if (runLocal) localResult = removeLocalMatching(criteria);
    if (runServer) {
      if (action === 'single-scan') {
        const ids = selectedScanIds();
        if (!ids.length) throw new Error('Select one scan in Scan History first');
        await api(`/api/admin/scans/${encodeURIComponent(ids[0])}`, { method: 'DELETE', body: deleteDetails });
        removeScanHistoryRecords([scanHistoryRecord(ids[0]) || { scanId: ids[0], uniqueScanId: ids[0], localId: ids[0] }]);
      } else if (action === 'selected-scans') {
        const ids = selectedScanIds();
        if (!ids.length) throw new Error('Select scans in Scan History first');
        await api('/api/admin/scans/delete-selected', { method: 'POST', body: { ids, ...deleteDetails } });
        removeScanHistoryRecords(ids.map((id) => scanHistoryRecord(id) || { scanId: id, uniqueScanId: id, localId: id }));
      } else if (action === 'multiple-parts') {
        await api('/api/admin/scans/delete-by-parts', { method: 'POST', body: { ...criteria, ...deleteDetails } });
        removeLocalMatching(criteria);
      } else if (action === 'dealer-scans') {
        if (!criteria.dealerCode) throw new Error('Dealer code is required');
        await api(`/api/admin/dealer/${encodeURIComponent(cleanDealerCode(criteria.dealerCode))}/scans`, { method: 'DELETE', body: deleteDetails });
        removeLocalMatching({ dealerCode: cleanDealerCode(criteria.dealerCode) });
      } else if (action === 'dealer-master') {
        if (!criteria.dealerCode) throw new Error('Dealer code is required');
        await api(`/api/admin/dealer/${encodeURIComponent(cleanDealerCode(criteria.dealerCode))}/master`, { method: 'DELETE', body: {} });
      } else if (action === 'dealer-full') {
        if (!criteria.dealerCode) throw new Error('Dealer code is required');
        await api(`/api/admin/dealer/${encodeURIComponent(cleanDealerCode(criteria.dealerCode))}/all`, { method: 'DELETE', body: deleteDetails });
        removeLocalMatching({ dealerCode: cleanDealerCode(criteria.dealerCode) });
      } else if (action === 'unknown') {
        await api('/api/admin/cleanup-unknown-parts', { method: 'POST', body: { ...criteria, ...deleteDetails } });
        removeLocalMatching(criteria);
      }
    }
    toast(`Cleanup complete${runLocal ? ` | Local ${localResult.localQueueDeleted}` : ''}`);
    await refreshAfterDelete();
  }

  async function checkPartCleanup(form) {
    const payload = formObject(form);
    const params = new URLSearchParams(payload);
    const data = await api(`/api/admin/part/check?${params.toString()}`);
    const node = $('#partCleanupResult');
    node.className = 'form-message success';
    node.innerHTML = `
      <strong>${escapeHtml(data.normalizedPartNumber)}</strong><br>
      Master: ${escapeHtml(data.masterRecord ? data.masterRecord.partName || 'Found' : 'Not found')}<br>
      Scan count: ${escapeHtml(data.scanCount || 0)}<br>
      Bin locations: ${escapeHtml((data.binLocations || []).join(', ') || '-')}<br>
      Last scan time: ${escapeHtml(data.lastScanTime ? dateTime(data.lastScanTime) : '-') }<br>
      Reports affected: ${escapeHtml((data.reportsAffected || []).join(', ') || '-')}
    `;
  }

  async function checkMultiPartCleanup(form) {
    const payload = formObject(form);
    const data = await api('/api/admin/parts/check', { method: 'POST', body: payload });
    const rows = data.rows || [];
    $('#multiPartPreviewRows').innerHTML = rows.map((row) => `
      <tr>
        <td>${partLink(row.partNumber)}</td>
        <td>${escapeHtml(row.dealer || '-')}</td>
        <td>${escapeHtml(row.scanCount || 0)}</td>
        <td>${escapeHtml(row.lastScanTime ? dateTime(row.lastScanTime) : '-')}</td>
        <td>${row.masterFound ? '<span class="status-ok">Yes</span>' : '<span class="status-warn">No</span>'}</td>
      </tr>
    `).join('') || '<tr><td colspan="5" class="muted">No parts listed</td></tr>';
  }

  async function deletePartScope(scope) {
    const form = $('#partCleanupForm');
    const payload = formObject(form);
    if (!payload.partNumber) {
      toast('Enter part number first', 'error');
      return;
    }
    if (!(await confirmDeleteAction('Are you sure? This will archive selected part data and keep it in scan history.'))) return;
    const data = await api(`/api/admin/part/${scope}`, { method: 'DELETE', body: { ...payload, ...lastDeleteDetails() } });
    toast(`Part delete complete: ${data.deletedCount ?? data.scansDeleted ?? 0} removed`);
    await refreshAll();
    await checkPartCleanup(form).catch(() => {});
  }

  async function deleteMultiPartScope(scope) {
    const form = $('#multiPartCleanupForm');
    const payload = formObject(form);
    if (!payload.parts || !String(payload.parts).trim()) {
      toast('Enter part numbers first', 'error');
      return;
    }
    if (!(await confirmDeleteAction('Preview checked? This will archive listed part data and keep it in scan history.'))) return;
    const endpoint = scope === 'all' ? '/api/admin/parts/all' : '/api/admin/parts/scans';
    const data = await api(endpoint, { method: 'DELETE', body: { ...payload, ...lastDeleteDetails() } });
    toast(scope === 'all' ? `Deleted master ${data.masterDeleted || 0}, scans ${data.scansDeleted || 0}` : `Deleted scans ${data.deletedCount || 0}`);
    await refreshAll();
    await checkMultiPartCleanup(form).catch(() => {});
  }

  function setAdminDeleteMessage(message, type = 'success') {
    const node = $('#adminDeleteMessage');
    if (!node) return;
    node.className = `form-message ${type}`;
    node.textContent = message || '';
  }

  async function loadScanModificationHistory() {
    if (!isAdminUser()) return;
    const form = $('#scanModificationHistoryFilters');
    const query = form ? queryFromForm(form) : '';
    const data = await api(`/api/scan-audit/history${query ? `?${query}` : ''}`);
    const rows = data.rows || data.history || [];
    const tbody = $('#scanModificationHistoryRows');
    if (!tbody) return;
    tbody.innerHTML = rows.length ? rows.map((row) => `
      <tr>
        <td>${escapeHtml(row.timestamp ? dateTime(row.timestamp) : '-')}</td>
        <td><span class="status-pill">${escapeHtml(row.action || '-')}</span></td>
        <td>${escapeHtml(row.scanId || '-')}</td>
        <td>${escapeHtml(row.dealerCode || '-')}</td>
        <td>${escapeHtml(row.partNumber || '-')}</td>
        <td>${escapeHtml(row.performedByUsername || row.performedByName || '-')}</td>
        <td>${escapeHtml(row.reason || '-')}<br><span class="muted">${escapeHtml(row.remarks || '')}</span></td>
        <td><details><summary>View snapshots</summary><pre class="scan-audit-snapshot">${escapeHtml(JSON.stringify({ oldData: row.oldData, newData: row.newData }, null, 2))}</pre>${row.action === 'DELETE' ? `<button class="btn light restore-audited-scan" type="button" data-scan-id="${escapeHtml(row.scanId || '')}">Restore</button>` : ''}</details></td>
      </tr>
    `).join('') : '<tr><td colspan="8" class="muted">No scan modifications found.</td></tr>';
    enhanceDataTable(tbody.closest('table'), 'daksh_table_scan_modification_history');
  }

  function dealerDeleteCriteria() {
    const form = $('#dealerDeleteForm');
    const payload = form ? formObject(form) : {};
    payload.dealerCode = cleanDealerCode(payload.dealerCode || '');
    payload.deleteType = payload.deleteType || 'selected-parts';
    return payload;
  }

  let permanentCleanupPreviewData = null;
  let permanentCleanupInProgress = false;

  function updatePermanentCleanupActions() {
    const select = $('#permanentCleanupDealer');
    const selectedOption = select?.selectedOptions?.[0];
    const hasDealer = Boolean(select?.value);
    const locked = selectedOption?.dataset.cleanupStatus === 'DELETING';
    $('#permanentCleanupPreviewBtn').disabled = !hasDealer || permanentCleanupInProgress;
    $('#permanentDeleteDataBtn').disabled = !hasDealer || locked || permanentCleanupInProgress;
    $('#permanentDeleteDealerBtn').disabled = !hasDealer || locked || permanentCleanupInProgress;
  }

  async function loadPermanentCleanupDealers() {
    const select = $('#permanentCleanupDealer');
    if (!select) return;
    try {
      const data = await api('/api/admin-delete/permanent-cleanup/dealers');
      const selected = select.value;
      select.innerHTML = '<option value="">Select exact dealer</option>' + (data.dealers || []).map((dealer) =>
        `<option value="${escapeHtml(dealer.id)}" data-dealer-code="${escapeHtml(dealer.dealerCode)}" data-cleanup-status="${escapeHtml(dealer.cleanupStatus || '')}">${escapeHtml(dealer.dealerCode)} — ${escapeHtml(dealer.dealerName)}${dealer.cleanupStatus === 'DELETING' ? ' (cleanup may be running; preview to check)' : ''}</option>`
      ).join('');
      if (Array.from(select.options).some((option) => option.value === selected)) select.value = selected;
      updatePermanentCleanupActions();
    } catch (error) {
      setText('permanentCleanupResult', `Could not load dealer cleanup status. No deletion was performed. ${error.message}`);
      throw error;
    }
  }

  async function selectPermanentCleanupDealerByCode(dealerCode) {
    if (normalizeUiRole(state.user?.role) !== 'super_admin') {
      throw new Error('Only a Super Admin can permanently delete a complete dealer and its server data.');
    }
    await switchAdminDeleteTab('permanent');
    const select = $('#permanentCleanupDealer');
    const option = Array.from(select?.options || []).find((item) =>
      cleanDealerCode(item.dataset.dealerCode) === cleanDealerCode(dealerCode)
    );
    if (!option) throw new Error(`Dealer ${dealerCode} is no longer available for permanent cleanup.`);
    select.value = option.value;
    permanentCleanupPreviewData = null;
    updatePermanentCleanupActions();
    return option.value;
  }

  function renderPermanentCleanupPreview(data) {
    const target = $('#permanentCleanupPreview');
    if (!target) return;
    const { dealer, counts } = data;
    const rows = Object.entries(counts.perTable || {}).filter(([key, value]) => Number(value) > 0 && !['uniqueParts', 'uniqueUpiRecords'].includes(key));
    const labels = {
      scanRecords: 'Scan and inventory rows', uniqueParts: 'Unique parts', uniqueUpiRecords: 'Unique UPI records',
      upiRecords: 'Inventory rows with UPI', binsAndLocations: 'Bin locations and mappings', binTransfers: 'Bin transfers',
      dealerStockUploads: 'Uploaded dealer stock rows', mobileSyncRecords: 'Mobile sync records', devices: 'Devices',
      linkedUsers: 'Users with this dealer assignment', totalOperationalRecords: 'Total dealer records'
    };
    const summary = ['scanRecords', 'uniqueParts', 'uniqueUpiRecords', 'binsAndLocations', 'binTransfers', 'dealerStockUploads', 'mobileSyncRecords', 'devices', 'linkedUsers', 'totalOperationalRecords'];
    target.classList.remove('muted');
    target.innerHTML = `<h3>Impact for ${escapeHtml(dealer.dealerCode)} — ${escapeHtml(dealer.dealerName)}</h3><div class="cleanup-count-grid">${summary.map((key) => `<div><span>${escapeHtml(labels[key] || key)}</span><strong>${Number(counts[key] || 0).toLocaleString()}</strong></div>`).join('')}</div><details><summary>All scoped table counts (${rows.length} non-empty tables)</summary><ul>${rows.map(([key, value]) => `<li>${escapeHtml(key)}: ${Number(value).toLocaleString()}</li>`).join('') || '<li>No operational rows found.</li>'}</ul></details><p>Shared Part Master rows are excluded. User accounts are retained; only this dealer assignment is removed.</p>`;
  }

  async function previewPermanentCleanup() {
    const dealerId = $('#permanentCleanupDealer')?.value;
    if (!dealerId) throw new Error('Select a dealer first.');
    const data = await api('/api/admin-delete/permanent-cleanup/preview', { method: 'POST', body: { dealerId } });
    if ($('#permanentCleanupDealer')?.value !== dealerId) throw new Error('Dealer changed. Preview the selected dealer again.');
    permanentCleanupPreviewData = data;
    renderPermanentCleanupPreview(data);
    const selectedOption = $('#permanentCleanupDealer')?.selectedOptions?.[0];
    if (selectedOption) selectedOption.dataset.cleanupStatus = '';
    updatePermanentCleanupActions();
    setText('permanentCleanupResult', '');
  }

  async function executePermanentCleanup(operation, options = {}) {
    if (permanentCleanupInProgress) return;
    const select = $('#permanentCleanupDealer');
    const dealerId = select?.value;
    if (!dealerId) throw new Error('Select a dealer first.');
    permanentCleanupInProgress = true;
    const button = $(operation === 'DELETE_DEALER' ? '#permanentDeleteDealerBtn' : '#permanentDeleteDataBtn');
    const label = button.textContent;
    select.disabled = true;
    let progressTimer = null;
    let progressStopped = false;
    updatePermanentCleanupActions();
    try {
      await previewPermanentCleanup();
      updatePermanentCleanupActions();
      const { dealer, previewToken } = permanentCleanupPreviewData;
      const message = operation === 'DELETE_DEALER'
        ? `Are you sure you want to permanently delete dealer ${dealer.dealerCode} — ${dealer.dealerName} and all their data?`
        : `Are you sure you want to permanently delete all data for dealer ${dealer.dealerCode} — ${dealer.dealerName}? The dealer account will remain.`;
      if (!window.confirm(message)) return;
      if (select.value !== dealer.id) throw new Error('Dealer changed. Select the dealer and try again.');
      button.textContent = 'Deleting...';
      setText('permanentCleanupResult', 'Checking dealer scope and waiting for server confirmation...');
      const requestId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : '';
      // Poll only while this request is active; no overlapping requests or
      // misleading percentages (table work is uncommitted until verified).
      const progressPath = requestId ? `/api/admin-delete/permanent-cleanup/status/${requestId}` : '';
      const poll = async () => {
        if (progressStopped || !progressPath) return;
        try {
          const progress = await api(progressPath, { timeoutMs: 5000 });
          if (progressStopped) return;
          const stage = progress.stage;
          const message = stage === 'DELETE_TABLE'
            ? `Removing ${progress.table} (${progress.completedTables} of ${progress.totalTables} tables processed; not yet committed)...`
            : ({ CHECKING_SCOPE: 'Checking dealer records...', LOCKING_DEALER: 'Waiting for dealer lock...', REMOVING_ASSIGNMENTS: 'Removing dealer assignments...', VERIFYING: 'Verifying no scoped records remain...', COMMITTED: 'Server committed cleanup. Updating screen...', FAILED: 'Cleanup stopped. Checking final server response...' })[stage];
          if (message) setText('permanentCleanupResult', message);
        } catch (_error) { /* A status read must not interrupt cleanup. */ }
        if (!progressStopped) progressTimer = setTimeout(poll, 2000);
      };
      if (progressPath) progressTimer = setTimeout(poll, 1000);
      let result;
      try {
        result = await api('/api/admin-delete/permanent-cleanup/execute', {
          method: 'POST', timeoutMs: 240000,
          body: { dealerId: dealer.id, previewToken, operation, confirmed: true, ...(requestId ? { requestId } : {}) }
        });
      } catch (error) {
        // A gateway or connection timeout does not establish whether a
        // transaction committed. Recover the authoritative outcome if possible.
        let status;
        if (progressPath) {
          try { status = await api(progressPath, { timeoutMs: 5000 }); } catch (_statusError) {}
        }
        if (status?.status === 'SUCCEEDED' && status.result) result = status.result;
        else {
          const detail = status?.status === 'FAILED' ? status.message || error.message
            : status?.status === 'RUNNING' ? 'Cleanup is still running on the server. Do not submit another deletion; check dealer status later.'
            : error.message + ' Verify dealer status before retrying.';
          setText('permanentCleanupResult', detail);
          throw new Error(detail);
        }
      } finally {
        progressStopped = true;
        if (progressTimer !== null) clearTimeout(progressTimer);
      }
      button.textContent = 'Updating views...';
      let localCleanup = { localQueueDeleted: 0 };
      let localCleanupError = '';
      if (options.clearLocal !== false) {
        try {
          localCleanup = removeLocalMatching({ dealerCode: dealer.dealerCode });
        } catch (error) {
          localCleanupError = error.message || 'local pending scans could not be cleared';
          console.error('[DEALER CLEANUP] server cleanup committed, but local queue cleanup failed:', localCleanupError);
        }
      }
      const committedMessage = `Cleanup succeeded. Job ${result.jobId}. Removed ${Object.values(result.deletedCounts || {}).reduce((sum, n) => sum + Number(n || 0), 0).toLocaleString()} server rows${options.clearLocal === false ? '' : ` and ${Number(localCleanup.localQueueDeleted || 0).toLocaleString()} local pending scans`}. ${result.dealerDeleted ? 'Dealer account retired.' : 'Dealer account retained and unlocked.'}${localCleanupError ? ` Local cleanup failed: ${localCleanupError}.` : ''}`;
      permanentCleanupPreviewData = null;
      if (result.dealerDeleted) select.value = '';
      setText('permanentCleanupResult', committedMessage);
      const refreshJobs = [
        ['cleanup dealer list', () => loadPermanentCleanupDealers()],
        ['dealer selector', () => loadDealers({ force: true })],
        ['application views', () => refreshAfterDelete()]
      ];
      const refreshResults = await Promise.allSettled(refreshJobs.map(([, refresh]) => refresh()));
      const refreshErrors = refreshResults.flatMap((result, index) => {
        if (result.status === 'fulfilled') return [];
        const label = refreshJobs[index][0];
        console.warn(`[DEALER CLEANUP] ${label} refresh failed after committed cleanup:`, result.reason?.message || result.reason);
        return [`${label}: ${result.reason?.message || 'refresh failed'}`];
      });
      if (refreshErrors.length) {
        setText('permanentCleanupResult', `${committedMessage} The cleanup is committed; refresh failed: ${refreshErrors.join('; ')}. Reload this page to update the dealer list.`);
      }
    } finally {
      progressStopped = true;
      if (progressTimer !== null) clearTimeout(progressTimer);
      permanentCleanupInProgress = false;
      select.disabled = false;
      button.textContent = label;
      updatePermanentCleanupActions();
    }
  }

  function selectedAdminDeleteIds() {
    return Array.from(state.adminDeleteSelectedIds || []).filter(Boolean);
  }

  function adminDeleteVisibleRows() {
    const query = String($('#dealerDeleteSearch')?.value || '').trim().toLowerCase();
    const rows = state.adminDeleteRows || [];
    if (!query) return rows;
    return rows.filter((row) => [
      row.partNumber,
      row.partDescription,
      row.productCategory,
      row.binLocation,
      row.scanType,
      row.dealerCode,
      row.source,
      row.status
    ].some((value) => String(value || '').toLowerCase().includes(query)));
  }

  function updateAdminDeleteSelectionCount() {
    const visibleRows = adminDeleteVisibleRows();
    const selectedVisible = visibleRows.filter((row) => state.adminDeleteSelectedIds.has(row.id)).length;
    setText('dealerDeleteCount', `Selected: ${selectedAdminDeleteIds().length} | Visible: ${visibleRows.length}`);
    const selectAll = $('#dealerDeleteSelectAll');
    if (selectAll) {
      selectAll.checked = Boolean(visibleRows.length && selectedVisible === visibleRows.length);
      selectAll.indeterminate = selectedVisible > 0 && selectedVisible < visibleRows.length;
    }
  }

  function renderAdminDeleteRows() {
    const rows = adminDeleteVisibleRows();
    const tbody = $('#dealerDeleteRows');
    if (!tbody) return;
    tbody.innerHTML = rows.length ? rows.map((row) => `
      <tr>
        <td><input class="admin-delete-row-check" type="checkbox" value="${escapeHtml(row.id)}" ${state.adminDeleteSelectedIds.has(row.id) ? 'checked' : ''}></td>
        <td title="${escapeHtml(row.partNumber || '')}">${partLink(row.partNumber)}</td>
        <td title="${escapeHtml(row.partDescription || '')}">${escapeHtml(row.partDescription || '-')}</td>
        <td title="${escapeHtml(row.productCategory || '')}">${escapeHtml(row.productCategory || '-')}</td>
        <td title="${escapeHtml(row.binLocation || '')}">${escapeHtml(row.binLocation || '-')}</td>
        <td>${escapeHtml(row.quantity ?? 0)}</td>
        <td>${escapeHtml(row.scanType || '-')}</td>
        <td>${escapeHtml(row.dealerCode || '-')}</td>
        <td>${escapeHtml(row.dateTime ? dateTime(row.dateTime) : '-')}</td>
        <td>${escapeHtml(row.source || '-')}</td>
        <td>${escapeHtml(row.status || '-')}</td>
      </tr>
    `).join('') : '<tr><td colspan="11" class="muted">No rows found for this dealer/filter.</td></tr>';
    $$('.admin-delete-row-check').forEach((box) => {
      box.addEventListener('change', () => {
        if (box.checked) state.adminDeleteSelectedIds.add(box.value);
        else state.adminDeleteSelectedIds.delete(box.value);
        updateAdminDeleteSelectionCount();
      });
    });
    updateAdminDeleteSelectionCount();
  }

  async function showDealerDeleteParts() {
    const criteria = dealerDeleteCriteria();
    if (!criteria.dealerCode) throw new Error('Dealer Code required');
    const params = new URLSearchParams({
      dealerCode: criteria.dealerCode,
      deleteType: criteria.deleteType || '',
      dateFrom: criteria.dateFrom || '',
      dateTo: criteria.dateTo || ''
    });
    const data = await api(`/api/admin-delete/parts?${params.toString()}`);
    state.adminDeleteRows = data.rows || [];
    state.adminDeleteSelectedIds = new Set();
    state.adminDeleteLastPreview = null;
    renderAdminDeleteRows();
    setAdminDeleteMessage(`Loaded ${state.adminDeleteRows.length} rows for dealer ${criteria.dealerCode}`);
  }

  async function previewDealerDelete(options = {}) {
    const criteria = dealerDeleteCriteria();
    if (!criteria.dealerCode) throw new Error('Dealer Code required');
    const ids = options.allDealer ? [] : selectedAdminDeleteIds();
    const body = { ...criteria, ids, allDealer: Boolean(options.allDealer) };
    const data = await api('/api/admin-delete/preview', { method: 'POST', body });
    state.adminDeleteLastPreview = data;
    const total = data.totalCount ?? data.count ?? 0;
    setAdminDeleteMessage(`Preview count: ${total} rows. Scans ${data.scanCount || 0}, master ${data.masterCount || 0}, bins ${data.binCount || 0}, transfers ${data.transferCount || 0}`);
    return data;
  }

  async function deleteDealerSelectedRows() {
    const ids = selectedAdminDeleteIds();
    if (!ids.length) throw new Error('Select at least one row before Delete Selected');
    const preview = await previewDealerDelete();
    const count = Number(preview.totalCount ?? preview.count ?? ids.length);
    if (!count) throw new Error('Preview count is 0. Nothing will be deleted.');
    if (!(await confirmDeleteAction(`Preview count: ${count}. Archive selected rows for dealer ${dealerDeleteCriteria().dealerCode}?`))) return;
    const data = await api('/api/admin-delete/delete-selected', { method: 'POST', body: { dealerCode: dealerDeleteCriteria().dealerCode, ids, ...lastDeleteDetails() } });
    toast(`Deleted selected rows: ${data.deletedCount || 0}`);
    await showDealerDeleteParts();
    await refreshAfterDelete();
  }

  async function deleteAllForDealer() {
    const criteria = dealerDeleteCriteria();
    if (!criteria.dealerCode) throw new Error('Dealer Code required');
    if (String(criteria.deleteType).toLowerCase() === 'full-dealer-data') {
      await selectPermanentCleanupDealerByCode(criteria.dealerCode);
      await executePermanentCleanup('DELETE_DEALER');
      return;
    }
    const preview = await previewDealerDelete({ allDealer: true });
    const count = Number(preview.totalCount ?? preview.count ?? 0);
    if (!count) throw new Error('Preview count is 0. Nothing will be deleted.');
    if (!(await confirmDeleteAction(`Preview count: ${count}. Archive ALL selected type data for dealer ${criteria.dealerCode}?`))) return;
    const data = await api('/api/admin-delete/delete-all-dealer', { method: 'POST', body: { ...criteria, ...lastDeleteDetails() } });
    toast(`Dealer delete complete: scans ${data.scansDeleted || 0}, master ${data.masterDeleted || 0}, bins ${data.binsDeleted || 0}, transfers ${data.transferDeleted || 0}`);
    await showDealerDeleteParts().catch(() => {
      state.adminDeleteRows = [];
      renderAdminDeleteRows();
    });
    await refreshAfterDelete();
  }

  function resetDealerDelete() {
    state.adminDeleteRows = [];
    state.adminDeleteSelectedIds = new Set();
    state.adminDeleteLastPreview = null;
    const rows = $('#dealerDeleteRows');
    if (rows) rows.innerHTML = '<tr><td colspan="11" class="muted">Select dealer and click Show Parts.</td></tr>';
    setText('dealerDeleteCount', 'Selected: 0');
    setAdminDeleteMessage('');
  }

  function localDealerDeleteCount(criteria = {}) {
    const dealer = cleanDealerCode(criteria.dealerCode || '');
    const type = String(criteria.dataType || 'scan-data');
    if (!dealer) return { count: 0, queue: 0, log: 0 };
    if (!['scan-data', 'full-dealer-data'].includes(type)) return { count: 0, queue: 0, log: 0 };
    const matches = (record = {}) => cleanDealerCode(record.dealerCode || record.dealer || '') === dealer;
    const queue = getSyncQueue().filter(matches).length;
    const log = getSyncLog().filter(matches).length;
    return { count: queue + log, queue, log };
  }

  function deleteLocalDealerData(criteria = {}) {
    const dealer = cleanDealerCode(criteria.dealerCode || '');
    const type = String(criteria.dataType || 'scan-data');
    if (!dealer || !['scan-data', 'full-dealer-data'].includes(type)) return { deletedCount: 0, queueDeleted: 0, logDeleted: 0 };
    const matches = (record = {}) => cleanDealerCode(record.dealerCode || record.dealer || '') === dealer;
    const beforeQueue = getSyncQueue();
    const beforeLog = getSyncLog();
    const queue = beforeQueue.filter((record) => !matches(record));
    const log = beforeLog.filter((record) => !matches(record));
    saveSyncQueue(queue);
    writeJsonStorage(scopedStorageKey(SYNC_LOG_KEY), log);
    renderSyncQueue();
    renderSyncLog();
    return { deletedCount: (beforeQueue.length - queue.length) + (beforeLog.length - log.length), queueDeleted: beforeQueue.length - queue.length, logDeleted: beforeLog.length - log.length };
  }

  function locationDeleteCriteria() {
    const form = $('#locationDeleteForm');
    const payload = form ? formObject(form) : {};
    payload.dealerCode = cleanDealerCode(payload.dealerCode || '');
    payload.dataLocation = payload.dataLocation || 'local';
    payload.dataType = payload.dataType || 'scan-data';
    return payload;
  }

  async function checkLocationDeleteCount() {
    const criteria = locationDeleteCriteria();
    if (!criteria.dealerCode) throw new Error('Dealer Code required');
    const local = ['local', 'both'].includes(criteria.dataLocation) ? localDealerDeleteCount(criteria) : { count: 0 };
    let server = { totalCount: 0 };
    if (['server', 'both'].includes(criteria.dataLocation)) {
      server = await api('/api/admin-delete/check-location-count', { method: 'POST', body: criteria });
    }
    const total = Number(local.count || 0) + Number(server.totalCount || server.count || 0);
    state.locationDeleteLastCount = { criteria, local, server, total };
    setText('locationDeleteCount', `Count: ${total} | Local: ${local.count || 0} | Server: ${server.totalCount || server.count || 0}`);
    setAdminDeleteMessage(`Location preview count: ${total}`);
    return state.locationDeleteLastCount;
  }

  async function deleteLocationData() {
    const criteria = locationDeleteCriteria();
    if (!criteria.dealerCode) throw new Error('Dealer Code required');
    if (criteria.dataType === 'full-dealer-data' && ['server', 'both'].includes(criteria.dataLocation)) {
      await selectPermanentCleanupDealerByCode(criteria.dealerCode);
      await executePermanentCleanup('DELETE_DEALER', { clearLocal: criteria.dataLocation === 'both' });
      return;
    }
    const preview = await checkLocationDeleteCount();
    if (!preview.total) throw new Error('Preview count is 0. Nothing will be deleted.');
    const permanentServerDelete = criteria.dataType === 'full-dealer-data' && ['server', 'both'].includes(criteria.dataLocation);
    const confirmMessage = permanentServerDelete
      ? `Preview count: ${preview.total}. Permanently delete dealer ${criteria.dealerCode} and all of its server data? This also removes it from Dealer Master and Admin Delete Manager. This cannot be undone.${criteria.dataLocation === 'both' ? ' Matching local pending scans and sync history will be cleared after the server confirms deletion.' : ''}`
      : `Preview count: ${preview.total}. Delete ${criteria.dataType} from ${criteria.dataLocation} for dealer ${criteria.dealerCode}?`;
    if (!(await confirmDeleteAction(confirmMessage))) return;
    const deleteDetails = lastDeleteDetails();
    let local = { deletedCount: 0 };
    let server = { deletedCount: 0 };
    if (['server', 'both'].includes(criteria.dataLocation)) {
      server = await api('/api/admin-delete/delete-location-data', {
        method: 'POST',
        timeoutMs: permanentServerDelete ? 240000 : undefined,
        body: { ...criteria, ...deleteDetails }
      });
    }
    // For "both", retain offline data unless the authoritative server delete
    // succeeds. A timeout/error must never silently discard the local queue.
    if (['local', 'both'].includes(criteria.dataLocation)) local = deleteLocalDealerData(criteria);
    toast(`Delete complete. Local ${local.deletedCount || 0}, Server ${server.totalDeleted || server.deletedCount || 0}`);
    await checkLocationDeleteCount().catch(() => {});
    if (permanentServerDelete) await loadDealers({ force: true });
    await refreshAfterDelete();
  }

  function resetLocationDelete() {
    state.locationDeleteLastCount = null;
    setText('locationDeleteCount', 'Count: 0');
    setAdminDeleteMessage('');
  }

  function switchAdminDeleteTab(tab) {
    $$('.admin-delete-tab').forEach((button) => button.classList.toggle('active', button.dataset.adminDeleteTab === tab));
    $('#dealerDeletePanel')?.classList.toggle('active', tab === 'dealer');
    $('#locationDeletePanel')?.classList.toggle('active', tab === 'location');
    $('#permanentCleanupPanel')?.classList.toggle('active', tab === 'permanent');
    if (tab === 'permanent') return loadPermanentCleanupDealers().catch((error) => { toast(error.message, 'error'); throw error; });
    return Promise.resolve();
  }

  function setMultiSelectValues(select, values = []) {
    if (!select) return;
    const selected = new Set(cleanDealerAccessInput(values));
    const options = Array.from(select.options || []);
    if (select.multiple) {
      options.forEach((option) => {
        option.selected = selected.has(cleanDealerCode(option.value));
      });
    } else {
      const preferred = selected.has('ALL') ? 'ALL' : Array.from(selected)[0] || '';
      const match = options.find((option) => cleanDealerCode(option.value) === preferred);
      select.value = match ? match.value : (options[0] ? options[0].value : '');
    }
    updateDealerAccessBoxes();
  }

  function dealerAccessDisplay(access = []) {
    const codes = cleanDealerAccessInput(access);
    if (!codes.length) return '';
    if (codes.includes('ALL')) return 'All Dealers';
    return codes.map((code) => {
      const dealer = dealerByCode(code);
      return dealer ? formatDealerDisplay(dealer) : code;
    }).join(', ');
  }

  function dealerAccessSummary(select) {
    if (!select) return 'Select dealer access';
    const codes = cleanDealerAccessInput(select.multiple
      ? Array.from(select.selectedOptions || []).map((option) => option.value)
      : select.value);
    return dealerAccessDisplay(codes) || 'Select dealer access';
  }

  function updateDealerAccessBoxes() {
    const pairs = [
      ['#createUserDealerAccess', '#createUserDealerAccessBox'],
      ['#editUserDealerAccess', '#editUserDealerAccessBox']
    ];
    pairs.forEach(([selectId, boxId]) => {
      const box = $(boxId);
      if (box) box.textContent = dealerAccessSummary($(selectId));
    });
  }

  function renderDealerAccessOptions() {
    const dealers = (state.dealers || []).filter((dealer) => !isTestDealer(dealer) && dealer.active !== false);
    $$('.dealer-access-select').forEach((select) => {
      const selected = cleanDealerAccessInput(Array.from(select.selectedOptions || []).map((option) => option.value));
      select.innerHTML = '<option value="ALL">All Dealers</option>' + dealers.map((dealer) => (
        `<option value="${escapeHtml(dealer.dealerCode)}">${escapeHtml(formatDealerDisplay(dealer))}</option>`
      )).join('');
      setMultiSelectValues(select, selected);
    });
    updateDealerAccessBoxes();
  }

  function auditUserLabel(user = {}) {
    const role = roleDisplayName(user.role);
    const name = user.name || user.username || user.email || 'User';
    const username = user.username ? ` (${user.username})` : '';
    return `${name}${username} - ${role}`;
  }

  function auditAssignableUsers() {
    return (state.users || [])
      .filter((user) => user && user.active !== false && user.approved !== false)
      .sort((a, b) => String(a.name || a.username || '').localeCompare(String(b.name || b.username || ''), undefined, { numeric: true }));
  }

  function renderAuditUserOptions() {
    const select = $('#dealerAuditUserSelect');
    if (!select) return;
    const selected = select.value;
    const users = auditAssignableUsers();
    select.innerHTML = '<option value="">Select User</option>' + users.map((user) => (
      `<option value="${escapeHtml(user.id || '')}" data-name="${escapeHtml(user.name || user.username || '')}" data-username="${escapeHtml(user.username || '')}">${escapeHtml(auditUserLabel(user))}</option>`
    )).join('');
    if (selected && Array.from(select.options).some((option) => option.value === selected)) select.value = selected;
  }

  function applySelectedAuditUserToForm() {
    const select = $('#dealerAuditUserSelect');
    const input = $('#dealerAuditUserName');
    if (!select || !input) return;
    const option = select.selectedOptions && select.selectedOptions[0];
    if (!option || !option.value) return;
    input.value = option.dataset.name || option.dataset.username || option.textContent || '';
  }

  function auditUserDisplay(dealer = {}) {
    return dealer.auditorName || dealer.auditorUsername || dealer.auditUserName || '';
  }

  let userLoadPromise = null;
  let userRefreshQueued = false;
  async function loadUsers(options = {}) {
    if (!isAdmin()) return;
    if (normalizeUiRole(state.user?.role) !== 'super_admin' &&
        !(state.effectiveAccessLoaded && state.effectiveAccess['function:user-management']?.show === true && state.effectiveAccess['function:user-management']?.view === true)) return;
    if (userLoadPromise) {
      if (options.force === true) userRefreshQueued = true;
      return userLoadPromise;
    }
    userLoadPromise = (async () => {
      do {
        userRefreshQueued = false;
        const data = await api('/api/users');
        state.users = data.users || [];
        const activeSessionIds = new Set(state.users.filter((user) => user.session?.status === 'Active').map((user) => String(user.id || user._id || '')));
        for (const selectedId of selectedUserIds) if (!activeSessionIds.has(selectedId)) selectedUserIds.delete(selectedId);
        renderUsers();
        renderAuditUserOptions();
        if ($('#dealerAuditTab')) renderDealerMaster();
      } while (userRefreshQueued);
    })();
    try {
      return await userLoadPromise;
    } finally {
      userLoadPromise = null;
    }
  }

  function onUserActionChange(event) {
    const select = event.target.closest('.user-action-dropdown');
    if (!select || !$('#userRows')?.contains(select)) return;
    const action = select.value;
    select.value = '';
    if (!action) return;
    handleUserAction(select, action).catch((error) => toast(error.message, 'error'));
  }

  let userListPage = 1;
  const USER_LIST_PAGE_SIZE = 10;
  const selectedUserIds = new Set();
  let userSearchTimer = null;
  function filteredUsers() {
    const query = String($('#userSearchInput')?.value || '').trim().toLowerCase();
    const role = $('#userRoleFilter')?.value || '';
    const dealer = $('#userDealerFilter')?.value || '';
    const account = $('#userAccountFilter')?.value || '';
    const session = $('#userSessionFilter')?.value || '';
    return state.users.filter((user) => {
      const searchable = [user.name, user.username, user.email].join(' ').toLowerCase();
      const dealers = user.dealerAccess || [];
      const enabled = user.active !== false && user.isActive !== false;
      const approved = user.approved !== false;
      return (!query || searchable.includes(query))
        && (!role || normalizeUiRole(user.role) === role)
        && (!dealer || dealers.includes('ALL') || dealers.includes(dealer))
        && (!account || (account === 'enabled' ? enabled : account === 'blocked' ? !enabled : account === 'approved' ? approved : !approved))
        && (!session || (user.session?.status || 'Offline') === session);
    });
  }

  function renderUserSummary() {
    const enabled = state.users.filter((user) => user.active !== false && user.isActive !== false).length;
    const loggedIn = state.users.filter((user) => user.session?.status === 'Active').length;
    const setText = (id, value) => { const node = $(id); if (node) node.textContent = String(value); };
    setText('#userSummaryTotal', state.users.length);
    setText('#userSummaryEnabled', enabled);
    setText('#userSummaryLoggedIn', loggedIn);
    setText('#userSummaryOffline', state.users.length - loggedIn);
    setText('#userSummarySessions', `(${loggedIn} active session${loggedIn === 1 ? '' : 's'})`);
    const dealerSelect = $('#userDealerFilter');
    if (dealerSelect) {
      const selected = dealerSelect.value;
      const dealers = new Map();
      state.users.forEach((user) => (user.dealerAccess || []).forEach((code) => {
        if (code && code !== 'ALL') dealers.set(code, code);
      }));
      dealerSelect.innerHTML = '<option value="">All Dealers</option>' + Array.from(dealers.values()).sort().map((code) => `<option value="${escapeHtml(code)}">${escapeHtml(code)}</option>`).join('');
      if (dealers.has(selected)) dealerSelect.value = selected;
    }
  }

  function renderUsers() {
    const viewerRole = normalizeUiRole(state.user?.role);
    const canForceLogout = ['admin', 'super_admin'].includes(viewerRole);
    renderUserSummary();
    const rows = filteredUsers();
    const pageCount = Math.max(1, Math.ceil(rows.length / USER_LIST_PAGE_SIZE));
    userListPage = Math.min(userListPage, pageCount);
    const visibleUsers = rows.slice((userListPage - 1) * USER_LIST_PAGE_SIZE, userListPage * USER_LIST_PAGE_SIZE);
    const userRows = $('#userRows');
    if (!userRows) return;
    document.querySelectorAll('.user-row-actions-menu[data-portal="true"]').forEach((menu) => menu.remove());
    userRows.innerHTML = visibleUsers.map((user) => {
      const session = user.session || { status: 'Offline' };
      const accountEnabled = user.active !== false && user.isActive !== false;
      const userApproved = user.approved !== false;
      const sessionStatusClass = session.status === 'Active' ? 'user-badge-online' : session.status === 'Expired' ? 'user-badge-expired' : 'user-badge-offline';
      const canBulkEnd = canForceLogout && session.status === 'Active'
        && (viewerRole === 'super_admin' || normalizeUiRole(user.role) !== 'super_admin')
        && String(user.id) !== String(state.user?.id || state.user?._id || '');
      const canEndSession = canForceLogout
        && (viewerRole === 'super_admin' || normalizeUiRole(user.role) !== 'super_admin')
        && (viewerRole === 'super_admin' || String(user.id) !== String(state.user?.id || state.user?._id || ''));
      const menuId = `user-actions-${String(user.id).replace(/[^a-zA-Z0-9_-]/g, '')}`;
      return `
      <tr data-user-id="${escapeHtml(user.id)}">
        <td class="user-sticky-select"><input class="user-row-select" type="checkbox" aria-label="Select ${escapeHtml(user.username || user.name || 'user')}" data-id="${escapeHtml(user.id)}" ${canBulkEnd ? '' : 'disabled'} ${canBulkEnd && selectedUserIds.has(String(user.id)) ? 'checked' : ''}></td>
        <td class="user-name-cell user-sticky-name">${escapeHtml(user.name || user.username || '-')}</td>
        <td class="user-id-cell user-sticky-id">${escapeHtml(user.username || '-')}</td>
        <td>${escapeHtml(user.email)}</td>
        <td>${escapeHtml(roleDisplayName(user.role))}</td>
        <td>${escapeHtml(dealerAccessDisplay(user.dealerAccess || []))}</td>
        <td><span class="user-status-badge ${userApproved ? 'user-badge-approved' : 'user-badge-pending'}">${userApproved ? 'Approved' : 'Pending Approval'}</span></td>
        <td><span class="user-status-badge ${accountEnabled ? 'user-badge-active' : 'user-badge-blocked'}">${accountEnabled ? 'Active' : 'Blocked'}</span></td>
        <td><span class="user-status-badge ${sessionStatusClass}">${session.status === 'Active' ? 'Online' : escapeHtml(session.status || 'Offline')}</span></td>
        <td class="user-login-activity"><span>Login: ${session.startedAt ? escapeHtml(dateTime(session.startedAt)) : '-'}</span><span>Activity: ${session.lastActivityAt ? escapeHtml(dateTime(session.lastActivityAt)) : '-'}</span></td>
        <td class="user-actions-cell user-sticky-actions">
          <div class="user-actions-content">
          <button class="user-force-logout-icon" type="button" data-id="${escapeHtml(user.id)}" data-username="${escapeHtml(user.username)}" aria-label="Force logout ${escapeHtml(user.username || user.name)}" title="Force Logout" ${canEndSession && session.status === 'Active' ? '' : 'disabled'}>⏻</button>
          <button class="user-row-actions-toggle" type="button" data-menu-id="${menuId}" aria-expanded="false" aria-label="More actions for ${escapeHtml(user.username || user.name || 'user')}">•••</button><div id="${menuId}" class="user-row-actions-menu" data-id="${escapeHtml(user.id)}" data-active="${accountEnabled ? 'false' : 'true'}" data-email="${escapeHtml(user.email)}" data-username="${escapeHtml(user.username)}" hidden>
            <button type="button" data-user-action="edit">Edit</button>
            <button type="button" data-user-action="dealer-access">Manage Dealer Access</button>
            <button type="button" data-user-action="approve" ${userApproved ? 'disabled' : ''}>Approve</button>
            <button type="button" data-user-action="toggle">${accountEnabled ? 'Block' : 'Unblock'}</button>
            <button type="button" data-user-action="email">Email</button>
            <button type="button" data-user-action="send-reset">Send Password Reset Link</button>
            <button type="button" data-user-action="reset-password">Reset</button>
            <button type="button" data-user-action="delete">Delete</button>
          </div>
          <span class="sr-only user-action-data" data-id="${escapeHtml(user.id)}" data-active="${accountEnabled ? 'false' : 'true'}" data-email="${escapeHtml(user.email)}" data-username="${escapeHtml(user.username)}"></span>
          </div>
        </td>
      </tr>
    `;
    }).join('');
    userRows.querySelectorAll('.user-row-actions-menu').forEach((menu) => {
      menu.addEventListener('click', (event) => {
        const actionButton = event.target.closest('[data-user-action]');
        if (!actionButton || actionButton.disabled) return;
        closeUserActionsMenu(menu);
        handleUserAction({ dataset: menu.dataset }, actionButton.dataset.userAction).catch((error) => toast(error.message, 'error'));
      });
    });
    syncUserStickyOffsets();
    const pageInfo = $('#userPageInfo');
    if (pageInfo) pageInfo.textContent = rows.length ? `Showing ${(userListPage - 1) * USER_LIST_PAGE_SIZE + 1} to ${Math.min(userListPage * USER_LIST_PAGE_SIZE, rows.length)} of ${rows.length} users` : 'Showing 0 users';
    const buttons = $('#userPageButtons');
    if (buttons) buttons.innerHTML = `<span>${userListPage} / ${pageCount}</span>`;
    if ($('#userPrevPageBtn')) $('#userPrevPageBtn').disabled = userListPage <= 1;
    if ($('#userNextPageBtn')) $('#userNextPageBtn').disabled = userListPage >= pageCount;
    if ($('#selectVisibleUsers')) $('#selectVisibleUsers').checked = visibleUsers.length > 0 && visibleUsers.filter((user) => canForceLogout && user.session?.status === 'Active').every((user) => userRows.querySelector(`.user-row-select[data-id="${CSS.escape(String(user.id))}"]`)?.checked);
    updateUserBulkButton();
  }

  function updateUserBulkButton() {
    const viewerRole = normalizeUiRole(state.user?.role);
    const currentUserId = String(state.user?.id || state.user?._id || '');
    const selected = state.users.filter((user) => selectedUserIds.has(String(user.id || user._id || ''))
      && user.session?.status === 'Active'
      && ['admin', 'super_admin'].includes(viewerRole)
      && (viewerRole === 'super_admin' || normalizeUiRole(user.role) !== 'super_admin')
      && (viewerRole === 'super_admin' || String(user.id || user._id || '') !== currentUserId));
    const button = $('#forceLogoutSelectedBtn');
    if (!button) return;
    button.textContent = `⏻ Force Logout Selected (${selected.length})`;
    button.disabled = selected.length === 0;
  }

  function patchUserInState(id, patch = {}) {
    const user = state.users.find((item) => String(item.id || item._id || '') === String(id));
    if (!user) return;
    Object.assign(user, patch);
    if (user.session?.status !== 'Active') selectedUserIds.delete(String(id));
    renderUserSummary();
    const row = $('#userRows')?.querySelector(`tr[data-user-id="${CSS.escape(String(id))}"]`);
    const filteredIndex = filteredUsers().findIndex((item) => String(item.id || item._id || '') === String(id));
    const currentPageFirst = (userListPage - 1) * USER_LIST_PAGE_SIZE;
    if (!row || filteredIndex < currentPageFirst || filteredIndex >= currentPageFirst + USER_LIST_PAGE_SIZE) {
      renderUsers();
      return;
    }
    const cells = row.cells;
    const session = user.session || { status: 'Offline' };
    const enabled = user.active !== false && user.isActive !== false;
    const approved = user.approved !== false;
    cells[1].textContent = user.name || user.username || '-';
    cells[2].textContent = user.username || '-';
    cells[3].textContent = user.email || '';
    cells[4].textContent = roleDisplayName(user.role);
    cells[5].textContent = dealerAccessDisplay(user.dealerAccess || []);
    const setBadge = (cell, text, badgeClass) => {
      const badge = cell.querySelector('.user-status-badge');
      if (!badge) return;
      badge.className = `user-status-badge ${badgeClass}`;
      badge.textContent = text;
    };
    setBadge(cells[6], approved ? 'Approved' : 'Pending Approval', approved ? 'user-badge-approved' : 'user-badge-pending');
    setBadge(cells[7], enabled ? 'Active' : 'Blocked', enabled ? 'user-badge-active' : 'user-badge-blocked');
    setBadge(cells[8], session.status === 'Active' ? 'Online' : session.status || 'Offline', session.status === 'Active' ? 'user-badge-online' : session.status === 'Expired' ? 'user-badge-expired' : 'user-badge-offline');
    cells[9].innerHTML = `<span>Login: ${session.startedAt ? escapeHtml(dateTime(session.startedAt)) : '-'}</span><span>Activity: ${session.lastActivityAt ? escapeHtml(dateTime(session.lastActivityAt)) : '-'}</span>`;
    const forceButton = row.querySelector('.user-force-logout-icon');
    const viewerRole = normalizeUiRole(state.user?.role);
    const canEndSession = ['admin', 'super_admin'].includes(viewerRole)
      && (viewerRole === 'super_admin' || normalizeUiRole(user.role) !== 'super_admin')
      && (viewerRole === 'super_admin' || String(user.id) !== String(state.user?.id || state.user?._id || ''));
    if (forceButton) {
      forceButton.disabled = !(canEndSession && session.status === 'Active');
      forceButton.dataset.username = user.username || user.name || '';
      forceButton.setAttribute('aria-label', `Force logout ${user.username || user.name || 'user'}`);
    }
    const menu = row.querySelector('.user-row-actions-menu') || document.getElementById(`user-actions-${String(user.id).replace(/[^a-zA-Z0-9_-]/g, '')}`);
    if (menu) {
      menu.dataset.active = enabled ? 'false' : 'true';
      menu.dataset.email = user.email || '';
      menu.dataset.username = user.username || user.name || '';
      const approveButton = menu.querySelector('[data-user-action="approve"]');
      if (approveButton) approveButton.disabled = user.approved !== false;
      const toggleButton = menu.querySelector('[data-user-action="toggle"]');
      if (toggleButton) toggleButton.textContent = enabled ? 'Block' : 'Unblock';
    }
    if ($('#selectVisibleUsers')) {
      const visible = filteredUsers().slice(currentPageFirst, currentPageFirst + USER_LIST_PAGE_SIZE).filter((item) => item.session?.status === 'Active');
      $('#selectVisibleUsers').checked = visible.length > 0 && visible.every((item) => selectedUserIds.has(String(item.id || item._id || '')));
    }
    updateUserBulkButton();
  }

  function applyReturnedUser(id, returnedUser, extra = {}) {
    const current = state.users.find((item) => String(item.id || item._id || '') === String(id));
    patchUserInState(id, { ...(returnedUser || {}), dealerAccess: returnedUser?.dealerAccess || current?.dealerAccess || [], session: current?.session || { status: 'Offline' }, ...extra });
  }

  async function handleUserAction(select, action) {
    const id = select.dataset.id;
    if (!id) return;
    if (action === 'edit') {
      openEditUserModal(id);
      return;
    }
    if (action === 'dealer-access') {
      openEditUserModal(id);
      $('#editUserForm [name="dealerAccess"]')?.focus();
      return;
    }
    if (action === 'approve') {
      const result = await api(`/api/users/${id}/approve`, { method: 'PUT', body: {} });
      applyReturnedUser(id, result.user, { approved: true, active: true, isActive: true });
      toast('User approved');
      return;
    }
    if (action === 'toggle') {
      const result = await api(`/api/users/${id}/block`, { method: 'PUT', body: { active: select.dataset.active } });
      const active = select.dataset.active === 'true';
      applyReturnedUser(id, result.user, { active, isActive: active });
      toast(select.dataset.active === 'true' ? 'User activated' : 'User blocked');
      return;
    }
    if (action === 'email') {
      const email = window.prompt('Enter new email ID for OTP reset', select.dataset.email || '');
      if (!email) return;
      await api(`/api/auth/users/${id}/email`, { method: 'POST', body: { email } });
      toast('User email updated');
      patchUserInState(id, { email: email.trim().toLowerCase() });
      return;
    }
    if (action === 'send-reset') {
      const email = String(select.dataset.email || '').trim();
      const [localPart, domain] = email.split('@');
      const masked = domain ? `${localPart.slice(0, 2)}****@${domain}` : '';
      if (!email) throw new Error('Add a registered email address before sending a reset link.');
      if (!window.confirm(`Send password reset link to the registered email address?\n\n${masked}`)) return;
      const data = await api(`/api/admin/users/${encodeURIComponent(id)}/send-password-reset`, { method: 'POST', body: {} });
      toast(data.message || 'Password reset request submitted', data.success === false ? 'error' : 'success');
      return;
    }
    if (action === 'reset-password') {
      const password = window.prompt('Enter new password for this user');
      if (!password) return;
      const result = await api(`/api/auth/users/${id}/reset-password`, { method: 'POST', body: { password } });
      toast('Password reset by admin');
      applyReturnedUser(id, result.user, { session: { status: 'Offline' } });
      return;
    }
    if (action === 'delete') {
      if (state.user && String(state.user.id) === String(id)) {
        toast('You cannot delete your own logged-in admin user', 'error');
        return;
      }
      const username = select.dataset.username || 'this user';
      if (!window.confirm(`Delete user "${username}" permanently? This user will not be able to login.`)) return;
      const previousUsers = state.users.slice();
      const deletedId = String(id);
      state.users = state.users.filter((user) => String(user.id || user._id || '') !== deletedId);
      renderUsers();
      try {
        await api(`/api/users/${id}`, { method: 'DELETE', body: {} });
      } catch (error) {
        state.users = previousUsers;
        renderUsers();
        throw error;
      }
      toast('User deleted. Login blocked for that user.');
    }
  }

  function showCreatedUser(user) {
    if (!user) return;
    const userId = String(user.id || user._id || '');
    const username = String(user.username || '').toLowerCase();
    const existingIndex = state.users.findIndex((item) => (
      (userId && String(item.id || item._id || '') === userId) ||
      (username && String(item.username || '').toLowerCase() === username)
    ));
    if (existingIndex >= 0) state.users.splice(existingIndex, 1, user);
    else state.users.unshift(user);
    renderUsers();
  }

  function openEditUserModal(id) {
    const user = state.users.find((item) => String(item.id) === String(id));
    if (!user) {
      toast('User not found', 'error');
      return;
    }
    const form = $('#editUserForm');
    $('#editUserMessage').textContent = '';
    form.elements.id.value = user.id || '';
    form.elements.name.value = user.name || '';
    form.elements.username.value = user.username || '';
    form.elements.email.value = user.email || '';
    form.elements.role.value = ['super_admin', 'admin', 'audit_user', 'mobile_user'].includes(user.role) ? user.role : 'audit_user';
    renderDealerAccessOptions();
    setMultiSelectValues(form.elements.dealerAccess, user.dealerAccess || []);
    form.elements.password.value = '';
    form.elements.pin.value = '';
    form.elements.approved.checked = user.approved !== false;
    form.elements.active.checked = user.active !== false;
    $('#editUserModal').classList.remove('hidden');
  }

  function closeEditUserModal() {
    $('#editUserModal')?.classList.add('hidden');
  }

  function openCreateUserModal() {
    const modal = $('#createUserModal');
    if (!modal) return;
    modal.classList.remove('hidden');
    setTimeout(() => modal.querySelector('[name="name"]')?.focus(), 0);
  }

  function closeCreateUserModal() {
    $('#createUserModal')?.classList.add('hidden');
  }

  function positionUserActionsMenu(button) {
    const menu = button?.dataset?.menuId ? document.getElementById(button.dataset.menuId) : null;
    if (!menu) return;
    document.querySelectorAll('.user-row-actions-menu:not([hidden])').forEach((openMenu) => {
      if (openMenu !== menu) closeUserActionsMenu(openMenu);
    });
    if (!menu.hidden) {
      closeUserActionsMenu(menu);
      return;
    }
    document.body.appendChild(menu);
    menu.dataset.portal = 'true';
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    const anchor = button.getBoundingClientRect();
    const width = menu.offsetWidth || 200;
    const height = menu.offsetHeight || 260;
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, anchor.right - width));
    const below = anchor.bottom + 6;
    const top = below + height <= window.innerHeight - 8
      ? below
      : Math.max(8, anchor.top - height - 6);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  function closeUserActionsMenu(menu) {
    if (!menu) return;
    menu.hidden = true;
    const button = document.querySelector(`.user-row-actions-toggle[data-menu-id="${CSS.escape(menu.id)}"]`);
    button?.setAttribute('aria-expanded', 'false');
  }

  function syncUserStickyOffsets() {
    const table = $('.user-management-table');
    const header = table?.tHead?.rows?.[0];
    if (!header) return;
    const selectWidth = header.querySelector('.user-sticky-select')?.getBoundingClientRect().width || 40;
    const nameWidth = header.querySelector('.user-sticky-name')?.getBoundingClientRect().width || 145;
    table.querySelectorAll('.user-sticky-name').forEach((cell) => { cell.style.left = `${Math.round(selectWidth)}px`; });
    table.querySelectorAll('.user-sticky-id').forEach((cell) => { cell.style.left = `${Math.round(selectWidth + nameWidth)}px`; });
  }

  async function saveEditedUser(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const message = $('#editUserMessage');
    message.className = 'form-message';
    message.textContent = '';
    const payload = formObject(form);
    const id = payload.id;
    const password = String(payload.password || '');
    const pin = String(payload.pin || '').trim();
    if (!id) throw new Error('User not found');
    if (pin && !/^\d{4}$/.test(pin)) throw new Error('PIN must be exactly 4 digits');
    let result = await api(`/api/users/${id}`, {
      method: 'PUT',
      body: {
        name: payload.name,
        username: payload.username,
        email: payload.email,
        role: payload.role,
        dealerAccess: cleanDealerAccessInput(payload.dealerAccess),
        approved: form.elements.approved.checked,
        active: form.elements.active.checked
      }
    });
    if (password || pin) {
      result = await api(`/api/users/${id}/password`, {
        method: 'PUT',
        body: {
          ...(password ? { password } : {}),
          ...(pin ? { pin } : {})
        }
      });
    }
    message.className = 'form-message success';
    message.textContent = 'User updated';
    toast('User updated');
    applyReturnedUser(id, result.user, {
      name: payload.name,
      username: payload.username,
      email: payload.email,
      role: payload.role,
      dealerAccess: cleanDealerAccessInput(payload.dealerAccess),
      approved: form.elements.approved.checked,
      active: form.elements.active.checked,
      isActive: form.elements.active.checked,
      ...(password ? { session: { status: 'Offline' } } : {})
    });
    closeEditUserModal();
  }

  async function loadPairingQr() {
    const dealerCode = currentDealerCode();
    const data = await api(`/api/qr/pairing?dealerCode=${encodeURIComponent(dealerCode)}`);
    applyServerInfo(data);
    if (data.activeAudit) state.activeAudit = data.activeAudit;
    updateActiveAuditUi();
    setText('pairingStatusText', data.connectionStatus || (data.activeAudit ? 'Ready for mobile pairing' : 'Mobile sync disabled'));
    $('#pairingQrImage').src = data.dataUrl;
    const syncImage = $('#syncPairingQrImage');
    if (syncImage) syncImage.src = data.dataUrl;
    setText('syncQrPayload', data.value || JSON.stringify(data.pairing || {}));
    setText('networkDebugText', data.remoteUrl
      ? `Mobile data pairing ready: ${data.remoteUrl}. Refresh the QR after changing the remote URL.`
      : 'WiFi pairing only. Configure a secure remote access URL on this PC, restart Daksh, and refresh this QR before using mobile data.');
    addConnectionLog('QR refreshed', data.activeAudit ? 'success' : 'warning');
  }

  async function copyTextValue(value, label) {
    if (!value) throw new Error(`${label} is not available`);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(value);
    } else {
      const input = document.createElement('input');
      input.value = value;
      document.body.appendChild(input);
      input.select();
      document.execCommand('copy');
      input.remove();
    }
    toast(`${label} copied`);
  }

  async function copyServerUrl() {
    if (!state.serverInfo || !state.serverInfo.serverUrl) await loadPairingQr();
    const url = state.serverInfo ? state.serverInfo.serverUrl : '';
    if (!url || isLocalhostUrl(url)) {
      toast('Use automatic discovery, daksh.local, or the temporary pairing QR for mobile.', 'error');
      return;
    }
    await copyTextValue(url, 'Server URL');
  }

  async function copyHealthUrl() {
    if (!state.serverInfo || !state.serverInfo.healthUrl) await loadPairingQr();
    await copyTextValue(state.serverInfo.healthUrl, 'Health URL');
  }

  async function copyMobileScannerUrl() {
    if (!state.serverInfo || !state.serverInfo.mobileScannerUrl) await loadPairingQr();
    const url = resolveMobileScannerUrl(state.serverInfo || {});
    if (!url || isLocalhostUrl(url)) {
      toast('Use automatic discovery, daksh.local, or the temporary pairing QR for mobile.', 'error');
      return;
    }
    await copyTextValue(url, 'Mobile scanner URL');
  }

  async function testConnection() {
    try {
      const data = await loadHealth();
      setLivePill('pairingConnectionStatus', 'Server Reachable', true);
      setText('pairingStatusText', 'Server Reachable');
      addConnectionLog('Health API success', 'success');
      toast(data.success ? 'Server Reachable' : 'Connection checked');
      return data;
    } catch (error) {
      setLivePill('pairingConnectionStatus', 'Connection Failed', false);
      setText('pairingStatusText', 'Connection Failed');
      addConnectionLog(`Connection Failed: ${error.message}`, 'error');
      throw error;
    }
  }

  async function runNetworkTest() {
    const data = await api('/api/devices/network-test');
    applyServerInfo(data);
    const firewallText = data.firewallBlocked ? 'Firewall may be blocking mobile access' : 'Port open on this server';
    setText('networkDebugText', `Server: ${data.serverUrl || data.healthUrl || '-'} | ${firewallText}. Cloud sync works across networks.`);
    addConnectionLog(`Network test: ${firewallText}`, data.firewallBlocked ? 'warning' : 'success');
    toast('Network test completed');
  }

  async function refreshAll() {
    await loadDealers();
    const viewJobs = [
      loadDashboard(),
      loadSyncStatus(),
      loadSmartBinSuggestionSettings()
    ];
    if ($('#reports')?.classList.contains('active')) viewJobs.push(loadCategories());
    if ($('#scan')?.classList.contains('active')) {
      viewJobs.push(loadScanHistory(), loadBarcodeBins(), loadPairingQr());
      if (isAdmin()) viewJobs.push(loadBins());
    }
    if ($('#binTransfer')?.classList.contains('active')) {
      // The view may have been restored before loadDealers populated its
      // dealer select, so openView's early bin request can have no dealer.
      // Retry after dealer options and current selection are ready.
      const dealerCode = binTransferCriteria().dealerCode || currentDealerCode();
      if (dealerCode) viewJobs.push(loadBinTransferBins(dealerCode));
      viewJobs.push(loadBinTransferHistory());
    }
    if ($('#master')?.classList.contains('active')) {
      viewJobs.push(loadPartSearchFilters());
      if (normalizeUiRole(state.user?.role) === 'super_admin' || state.effectiveAccess['function:part-master-import']?.import === true) viewJobs.push(loadCatalogueRequiredColumns());
      if (normalizeUiRole(state.user?.role) === 'super_admin' || state.effectiveAccess['function:user-management']?.view === true) viewJobs.push(loadUsers());
      if (normalizeUiRole(state.user?.role) === 'super_admin') viewJobs.push(loadAuthSessionSettings());
    }
    if ($('#devices')?.classList.contains('active')) viewJobs.push(loadDevices(), loadPairingQr());
    await Promise.all(viewJobs);
    renderSyncQueue();
    renderSyncLog();
    renderConnectionLog();
  }

  function startDashboardFallbackRefresh() {
    if (state.dashboardFallbackTimer) clearInterval(state.dashboardFallbackTimer);
    if (!state.dashboardVisibilityListenerAttached) {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden || !$('#dashboard')?.classList.contains('active')) return;
        const stale = !state.dashboardLoaded
          || state.dashboardLoadedScopeKey !== dashboardViewScopeKey()
          || Date.now() - state.dashboardLastLoadedAt >= 60000;
        if (stale) loadDashboard().catch((error) => console.warn('[DASHBOARD] visibility refresh failed', error.message));
      });
      state.dashboardVisibilityListenerAttached = true;
    }
    state.dashboardFallbackTimer = setInterval(() => {
      if (!document.hidden && $('#dashboard')?.classList.contains('active')) {
        const stale = !state.dashboardLoaded
          || state.dashboardLoadedScopeKey !== dashboardViewScopeKey()
          || Date.now() - state.dashboardLastLoadedAt >= 60000;
        if (stale) loadDashboard().catch((error) => console.warn('[DASHBOARD] scheduled refresh failed', error));
      }
    }, 60000);
  }

  function expandCodeRange(startValue, endValue) {
    const start = String(startValue || '').trim();
    const end = String(endValue || '').trim();
    const startMatch = start.match(/^(.+?)(\d+)$/);
    const endMatch = end.match(/^(.+?)(\d+)$/);
    if (startMatch && endMatch && startMatch[1].toUpperCase() === endMatch[1].toUpperCase()) {
      const first = Number(startMatch[2]);
      const last = Number(endMatch[2]);
      if (!Number.isFinite(first) || !Number.isFinite(last)) return [];
      const min = Math.min(first, last);
      const max = Math.max(first, last);
      const total = max - min + 1;
      if (total > 1000) throw new Error('Maximum 1000 labels can be generated at once');
      const prefix = startMatch[1].toUpperCase();
      const width = Math.max(startMatch[2].length, endMatch[2].length);
      return Array.from({ length: total }, (_, index) => `${prefix}${String(min + index).padStart(width, '0')}`);
    }
    const letterStart = start.match(/^(.+?)([A-Za-z])$/);
    const letterEnd = end.match(/^(.+?)([A-Za-z])$/);
    if (!letterStart || !letterEnd || letterStart[1].toUpperCase() !== letterEnd[1].toUpperCase()) return [];
    const first = letterStart[2].toUpperCase().charCodeAt(0);
    const last = letterEnd[2].toUpperCase().charCodeAt(0);
    const step = first <= last ? 1 : -1;
    const total = Math.abs(last - first) + 1;
    if (total > 1000) throw new Error('Maximum 1000 labels can be generated at once');
    const prefix = letterStart[1].toUpperCase();
    return Array.from({ length: total }, (_, index) => `${prefix}${String.fromCharCode(first + index * step)}`);
  }

  function splitPlainPartNumbers(value) {
    return String(value || '')
      .split(/[\n,/]+/)
      .map((item) => item.trim().toUpperCase())
      .filter(Boolean);
  }

  function parsePlainBinLabelLine(line) {
    const text = String(line || '').trim();
    if (!text) return null;
    let binLocation = text;
    let partText = '';
    const separator = text.match(/^(.+?)\s*(?:\||:|=>)\s*(.+)$/);
    if (separator) {
      binLocation = separator[1];
      partText = separator[2];
    } else {
      const firstSplit = text.match(/^(\S+)\s+(.+)$/);
      if (firstSplit && /\d/.test(firstSplit[2])) {
        binLocation = firstSplit[1];
        partText = firstSplit[2];
      }
    }
    return {
      binLocation: binLocation.trim().toUpperCase(),
      partNumbers: splitPlainPartNumbers(partText)
    };
  }

  function plainBinLabelOptions() {
    return {
      dealerCode: cleanDealerCode($('#plainBinDealer')?.value || ''),
      outputMode: $('#plainBinOutputMode')?.value || 'plain',
      paperSize: $('#plainBinPaperSize').value,
      orientation: $('#plainBinOrientation').value,
      paperWidthMm: Number($('#plainBinPaperWidth').value || 210),
      paperHeightMm: Number($('#plainBinPaperHeight').value || 297),
      labelWidthMm: Number($('#plainBinLabelWidth').value || 62),
      labelHeightMm: Number($('#plainBinLabelHeight').value || 24),
      columns: Number($('#plainBinColumns').value || 3),
      maxParts: Number($('#plainBinMaxParts').value || 5),
      marginMm: Number($('#plainBinMarginMm').value || 8),
      gapMm: Number($('#plainBinGapMm').value || 4),
      binFontSize: Number($('#plainBinFontSize').value || 10),
      partFontSize: Number($('#plainPartFontSize').value || 8)
    };
  }

  function updatePlainBinOutputMode() {
    const qrMode = $('#plainBinOutputMode')?.value === 'part-bin-qr';
    setText('plainBinLabelPdfBtn', 'Generate & Download PDF');
    setText('plainBinQrHint', qrMode
      ? 'Each QR stores both the Part Number and Bin Location. Scan it to read both values.'
      : 'Text labels show the bin location and the selected or available part numbers.');
    schedulePlainBinPreview();
  }

  function updatePlainBinLabelMode() {
    const mode = $('#plainBinLabelMode')?.value || 'single';
    $$('[data-print-mode]').forEach((node) => {
      const modes = String(node.dataset.printMode || '').split(/\s+/);
      node.hidden = !modes.includes(mode);
    });
    const hints = {
      single: 'Select one bin location. A bin label is created even if no part is supplied.',
      bulk: 'Select multiple bins, paste locations, or add a range. Each bin receives one label.',
      'bin-part': 'Select one bin and enter the part numbers to appear on its label.',
      'bin-auto-parts': 'Select a bin to automatically load its available parts from the current dealer stock.'
    };
    setText('plainBinModeHint', hints[mode] || 'Select a dealer and bin location to begin.');
    schedulePlainBinPreview();
  }

  let plainBinPreviewTimer = null;
  let plainBinPreviewRequestId = 0;

  function renderPlainBinPreview(items = [], outputMode = 'plain') {
    const target = $('#plainBinPreview');
    const count = items.length;
    setText('plainBinPreviewCount', `${count} label${count === 1 ? '' : 's'}`);
    if (!target) return;
    if (!count) {
      target.innerHTML = '<p class="muted">The first generated label will appear here.</p>';
      return;
    }
    const first = items[0];
    if (outputMode === 'part-bin-qr') {
      if (first.binOnly) {
        target.innerHTML = `<article class="plain-label-preview-sheet qr"><img src="${escapeHtml(first.dataUrl || '')}" alt="QR for bin ${escapeHtml(first.binLocation || '')}"><div><strong>${escapeHtml(first.binLocation || '')}</strong><b>Bin label</b><small>No available parts</small></div></article>`;
        return;
      }
      target.innerHTML = `<article class="plain-label-preview-sheet qr"><img src="${escapeHtml(first.dataUrl || '')}" alt="QR for ${escapeHtml(first.partNumber || '')}"><div><strong>${escapeHtml(first.binLocation || '')}</strong><b>${escapeHtml(first.partNumber || '')}</b><small>QR + Bin + Part Number</small></div></article>`;
      return;
    }
    const parts = (first.partNumbers || []).slice(0, Number($('#plainBinMaxParts')?.value || 8));
    target.innerHTML = `<article class="plain-label-preview-sheet text"><strong>${escapeHtml(first.binLocation || '')}</strong><div>${parts.length ? parts.map((part) => `<b>${escapeHtml(part)}</b>`).join('') : '<span>Bin location label</span>'}</div></article>`;
  }

  async function previewPlainBinLabels() {
    const items = plainBinLabelItemsFromInput();
    if (!items.length) {
      renderPlainBinPreview([]);
      setText('plainBinPreviewStatus', 'Select a bin location to preview.');
      return;
    }
    const requestId = ++plainBinPreviewRequestId;
    setText('plainBinPreviewStatus', 'Updating preview…');
    const options = plainBinLabelOptions();
    const data = await api('/api/qr/bin-location-label-pdf', { method: 'POST', body: { items, format: 'json', ...options } });
    if (requestId !== plainBinPreviewRequestId) return;
    renderPlainBinPreview(data.items || [], options.outputMode);
    setText('plainBinPreviewStatus', data.binOnlyFallback
      ? `${data.items?.length || 0} bin label${data.items?.length === 1 ? '' : 's'} ready. No available parts were found; the selected bin QR label is shown.`
      : `${data.items?.length || 0} label${data.items?.length === 1 ? '' : 's'} ready. Preview uses the same label data as the PDF.`);
  }

  function schedulePlainBinPreview() {
    if (plainBinPreviewTimer) clearTimeout(plainBinPreviewTimer);
    plainBinPreviewTimer = setTimeout(() => {
      previewPlainBinLabels().catch((error) => {
        renderPlainBinPreview([]);
        setText('plainBinPreviewStatus', error.message || 'Preview could not be generated.');
      });
    }, 250);
  }

  function plainBinLabelItemsFromInput() {
    const mode = $('#plainBinLabelMode')?.value || 'single';
    const dealerCode = cleanDealerCode($('#plainBinDealer')?.value || '');
    const selectedBins = plainBinSelectedValues();
    const targetBins = selectedBins;
    const items = [];
    const addItem = (item) => {
      if (!item || !item.binLocation) return;
      items.push(item);
    };

    if (mode === 'single' || mode === 'bin-part' || mode === 'bin-auto-parts') {
      targetBins.forEach((binLocation) => addItem({
        binLocation,
        dealerCode,
        includeAvailableParts: mode === 'bin-auto-parts',
        partNumbers: mode === 'bin-part' ? splitPlainPartNumbers($('#plainBinParts')?.value || '') : []
      }));
    }

    if (mode === 'bulk') {
      targetBins.forEach((binLocation) => addItem({ binLocation, dealerCode, partNumbers: [] }));
      String($('#plainBulkBinLocations')?.value || '').split(/\r?\n/).forEach((line) => addItem(parsePlainBinLabelLine(line)));
      const from = $('#plainBinRangeFrom')?.value || '';
      const to = $('#plainBinRangeTo')?.value || '';
      if (from || to) {
        const range = expandCodeRange(from, to);
        if (!range.length) throw new Error('Enter a valid bulk bin range');
        range.forEach((binLocation) => addItem({ binLocation, partNumbers: [] }));
      }
    }

    const byBin = new Map();
    items.forEach((item) => {
      const key = item.binLocation.toUpperCase();
      const existing = byBin.get(key) || { binLocation: key, dealerCode: item.dealerCode || '', includeAvailableParts: false, partNumbers: [] };
      const parts = new Set(existing.partNumbers);
      (item.partNumbers || []).forEach((partNumber) => parts.add(partNumber));
      byBin.set(key, {
        binLocation: key,
        dealerCode: existing.dealerCode || item.dealerCode || '',
        includeAvailableParts: existing.includeAvailableParts || item.includeAvailableParts === true,
        partNumbers: Array.from(parts)
      });
    });
    return Array.from(byBin.values());
  }

  function plainBinSelectedValues() {
    return Array.from(state.plainBinSelectedBins || [])
      .map(cleanDealerCode)
      .filter(Boolean);
  }

  function plainBinValuesFromBins(bins = []) {
    return bins
      .map((bin) => cleanDealerCode(bin.binLocation || bin.binCode || bin.bin || ''))
      .filter(Boolean);
  }

  function syncPlainBinHiddenSelect() {
    const select = $('#plainBinSelect');
    if (!select) return;
    const selected = new Set(plainBinSelectedValues());
    Array.from(select.options || []).forEach((option) => {
      option.selected = selected.has(cleanDealerCode(option.value));
    });
  }

  function updatePlainBinSelectedView() {
    const values = plainBinSelectedValues();
    const button = $('#plainBinSelectButton');
    if (button) {
      const label = values.length ? (values.length === 1 ? values[0] : `${values.length} bins selected`) : 'Select bin location(s)';
      const labelNode = button.querySelector('.ds-select-label');
      if (labelNode) labelNode.textContent = label;
      else button.textContent = label;
      button.title = values.join(', ');
    }
    const list = $('#plainBinSelectedList');
    if (list) {
      list.innerHTML = values.length
        ? values.map((value) => `<span class="plain-bin-chip" title="${escapeHtml(value)}">${escapeHtml(value)}<button class="plain-bin-chip-remove" type="button" data-bin="${escapeHtml(value)}" aria-label="Remove ${escapeHtml(value)}" title="Remove ${escapeHtml(value)}">×</button></span>`).join('')
        : '<span class="muted">No bin selected</span>';
    }
    syncPlainBinHiddenSelect();
    schedulePlainBinPreview();
  }

  function renderPlainBinShowList(bins = state.plainBinLocations || []) {
    const rows = bins || [];
    setText('plainBinShowCount', `${rows.length} bin location${rows.length === 1 ? '' : 's'}`);
    const selected = new Set(plainBinSelectedValues());
    const body = $('#plainBinShowRows');
    if (!body) return;
    body.innerHTML = rows.length ? rows.map((bin) => {
      const binCode = cleanDealerCode(bin.binLocation || bin.binCode || bin.bin || '');
      const isSelected = selected.has(binCode);
      return `
        <tr class="${isSelected ? 'plain-bin-list-selected' : ''}">
          <td>${escapeHtml(binCode)}</td>
          <td>${escapeHtml(cleanDealerCode(bin.dealerCode || $('#plainBinDealer')?.value || ''))}</td>
          <td>${escapeHtml(bin.category || bin.binName || '')}</td>
          <td>${isSelected ? 'Selected' : 'Available'}</td>
        </tr>
      `;
    }).join('') : '<tr><td colspan="4" class="muted">No bin locations found for selected dealer.</td></tr>';
  }

  function renderPlainBinOptions(bins = []) {
    state.plainBinLocations = bins;
    const values = plainBinValuesFromBins(bins);
    const allowed = new Set(values);
    state.plainBinSelectedBins = new Set(plainBinSelectedValues().filter((value) => allowed.has(value)));
    const select = $('#plainBinSelect');
    if (select) {
      select.innerHTML = values.length
        ? values.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join('')
        : '<option value="">No bins found</option>';
    }

    const panel = $('#plainBinSelectPanel');
    if (panel) {
      panel.innerHTML = values.length ? values.map((value, index) => `
        <label class="plain-bin-multi-option">
          <input class="plain-bin-option" type="checkbox" value="${escapeHtml(value)}" data-index="${escapeHtml(index)}" ${state.plainBinSelectedBins.has(value) ? 'checked' : ''}>
          <span>${escapeHtml(value)}</span>
        </label>
      `).join('') : '<div class="bin-label-multi-empty">No bins found</div>';
    }

    updatePlainBinSelectedView();
    renderPlainBinShowList(bins);
  }

  let plainBinLoadedDealer = '';
  async function loadPlainBinOptions() {
    const dealerCode = cleanDealerCode($('#plainBinDealer')?.value || '');
    if (!dealerCode) {
      plainBinLoadedDealer = '';
      state.plainBinSelectedBins = new Set();
      renderPlainBinOptions([]);
      if ($('#plainBinShowPanel')) $('#plainBinShowPanel').hidden = true;
      return [];
    }
    const data = await api(`/api/qr/bins?dealerCode=${encodeURIComponent(dealerCode)}`);
    plainBinLoadedDealer = dealerCode;
    renderPlainBinOptions(data.bins || []);
    toast(`Loaded ${(data.bins || []).length} bin location(s)`);
    return data.bins || [];
  }

  async function showPlainBinLocations() {
    const dealerCode = cleanDealerCode($('#plainBinDealer')?.value || '');
    if (!dealerCode) throw new Error('Select dealer first');
    if (!state.plainBinLocations.length) await loadPlainBinOptions();
    renderPlainBinShowList(state.plainBinLocations || []);
    const panel = $('#plainBinShowPanel');
    if (panel) {
      panel.hidden = false;
      panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function selectedLabelBins() {
    return $('#labelSelectedBins').value
      .split(/[\n,]+/)
      .map((value) => cleanDealerCode(value))
      .filter(Boolean);
  }

  function labelOptions(format = 'json') {
    return {
      format,
      mode: $('#labelMode').value,
      dealerCode: cleanDealerCode($('#labelDealerSelect').value),
      binLocation: cleanDealerCode($('#labelBinSelect').value),
      category: $('#labelCategory').value.trim(),
      selectedBins: selectedLabelBins(),
      rangeFrom: cleanDealerCode($('#labelRangeFrom').value),
      rangeTo: cleanDealerCode($('#labelRangeTo').value),
      labelWidthMm: Number($('#labelWidthMm').value || 70),
      labelHeightMm: Number($('#labelHeightMm').value || 28),
      qrSizeMm: Number($('#labelQrSizeMm').value || 20),
      fontSize: Number($('#labelFontSize').value || 8),
      partFontSize: Number($('#labelPartFontSize').value || 11),
      descriptionFontSize: Number($('#labelDescriptionFontSize').value || 7),
      marginMm: Number($('#labelMarginMm').value || 8),
      gapMm: Number($('#labelGapMm').value || 3),
      labelsPerRow: Number($('#labelLabelsPerRow').value || 2),
      paperSize: $('#labelPaperSize').value,
      orientation: $('#labelOrientation').value,
      paperWidthMm: Number($('#labelPaperWidthMm').value || 210),
      paperHeightMm: Number($('#labelPaperHeightMm').value || 297)
    };
  }

  async function loadLabelBins() {
    const dealerCode = cleanDealerCode($('#labelDealerSelect').value);
    const category = $('#labelCategory').value.trim();
    const query = new URLSearchParams();
    if (dealerCode) query.set('dealerCode', dealerCode);
    if (category) query.set('category', category);
    const data = await api(`/api/qr/bins?${query.toString()}`);
    const selected = $('#labelBinSelect').value;
    $('#labelBinSelect').innerHTML = '<option value="">All bins</option>' + (data.bins || []).map((bin) => (
      `<option value="${escapeHtml(bin.binLocation || bin.binCode)}">${escapeHtml(bin.binLocation || bin.binCode)}${bin.category ? ` - ${escapeHtml(bin.category)}` : ''}</option>`
    )).join('');
    $('#labelBinSelect').value = Array.from($('#labelBinSelect').options).some((option) => option.value === selected) ? selected : '';
    toast(`Loaded ${(data.bins || []).length} bins`);
    return data.bins || [];
  }

  async function loadBarcodeBins() {
    const dealerCode = cleanDealerCode($('[name="dealerCode"]', $('#barcodeScanForm'))?.value || currentDealerCode());
    const list = $('#barcodeBinOptions');
    if (!list || !dealerCode) return [];
    const data = await api(`/api/qr/bins?dealerCode=${encodeURIComponent(dealerCode)}`);
    const bins = data.bins || [];
    list.innerHTML = bins.map((bin) => {
      const value = cleanDealerCode(bin.binLocation || bin.binCode || bin.bin || '');
      return value ? `<option value="${escapeHtml(value)}">${escapeHtml(bin.binName || bin.category || value)}</option>` : '';
    }).join('');
    return bins;
  }

  async function lookupBarcodePartLocation() {
    const form = $('#barcodeScanForm');
    const partInput = $('#barcodePartNumber');
    const status = $('#barcodePartLocationStatus');
    if (!form || !partInput || !status) return [];
    const partNumber = normalizePartText(partInput.value);
    const scanType = String(form.elements.type.value || '').toUpperCase();
    if (!['OUTWARD', 'FITTED'].includes(scanType) || !partNumber) return [];

    const dealerCode = cleanDealerCode(form.elements.dealerCode.value || currentDealerCode());
    if (!dealerCode) {
      status.textContent = 'Select a dealer to check available bin locations.';
      return [];
    }

    status.dataset.lookupDone = 'false';
    status.dataset.lookupPart = partNumber;
    status.textContent = 'Checking available bin locations...';
    const binInput = $('#barcodeBinLocation');
    binInput.value = '';
    localStorage.removeItem(BARCODE_LAST_BIN_KEY);
    updateScanTypeFields(form);
    try {
      const query = new URLSearchParams({ dealerCode, partNumber });
      const data = await api(`/api/bin-transfer/parts?${query.toString()}`);
      if (normalizePartText(partInput.value) !== partNumber) return [];
      const matches = (data.parts || []).filter((row) => normalizePartText(row.partNumber) === partNumber);
      const bins = Array.from(new Set(matches.map((row) => cleanDealerCode(row.currentBin || row.binLocation || row.binCode || '')).filter(Boolean)));
      status.dataset.lookupDone = 'true';
      status.dataset.lookupPart = partNumber;
      if (bins.length === 1) {
        binInput.value = bins[0];
        localStorage.setItem(BARCODE_LAST_BIN_KEY, bins[0]);
        $('#barcodeBinOptions').innerHTML = `<option value="${escapeHtml(bins[0])}"></option>`;
        status.textContent = `Available in bin ${bins[0]}. Scan the UPI / QR code next.`;
      } else if (bins.length > 1) {
        $('#barcodeBinOptions').innerHTML = bins.map((bin) => `<option value="${escapeHtml(bin)}"></option>`).join('');
        status.textContent = `Available in ${bins.length} bins. Select the bin for this part, then scan its UPI / QR code.`;
      } else {
        status.textContent = 'No available bin was found for this part. Enter the source bin location, then scan the UPI / QR code.';
      }
      updateScanTypeFields(form);
      if (bins.length > 1 || bins.length === 0) binInput.focus();
      return bins;
    } catch (error) {
      if (normalizePartText(partInput.value) !== partNumber) return [];
      status.dataset.lookupDone = 'true';
      status.textContent = `Could not check bin locations (${error.message}). Enter the source bin location manually.`;
      $('#barcodeBinLabel').classList.remove('hidden');
      binInput.focus();
      updateScanTypeFields(form);
      return [];
    }
  }

  async function lookupManualSourceBins(form = $('#manualScanForm')) {
    if (!form) return [];
    const scanType = String(form.elements.type?.value || '').toUpperCase();
    const partNumber = normalizePartText(form.elements.part?.value || '');
    if (!['OUTWARD', 'FITTED', 'DAMAGE'].includes(scanType) || !validPartText(partNumber)) return [];
    const dealerCode = cleanDealerCode(form.elements.dealerCode?.value || currentDealerCode());
    const binInput = form.elements.bin;
    const options = $('#manualBinOptions');
    const hint = $('#manualBinHint');
    if (!dealerCode || !binInput || !options) return [];

    if (hint) hint.textContent = 'Checking available source bins…';
    const data = await api(`/api/scans/resolve-code?${new URLSearchParams({ dealerCode,
      rawValue: partNumber, barcodeFormat: 'UNKNOWN', entryMode: 'manual' }).toString()}`);
    if (normalizePartText(form.elements.part?.value || '') !== partNumber) return [];
    const bins = (data.binOptions || []).map((row) => ({
      binLocation: cleanDealerCode(row.binLocation || ''),
      availableQty: Number(row.availableQty || 0)
    })).filter((row) => row.binLocation && row.availableQty > 0);
    const merged = Array.from(bins.reduce((byBin, row) => {
      byBin.set(row.binLocation, (byBin.get(row.binLocation) || 0) + row.availableQty);
      return byBin;
    }, new Map()), ([binLocation, availableQty]) => ({ binLocation, availableQty }))
      .sort((left, right) => left.binLocation.localeCompare(right.binLocation, undefined, { numeric: true }));

    options.innerHTML = merged.map((row) => `<option value="${escapeHtml(row.binLocation)}" label="Available: ${escapeHtml(row.availableQty)}"></option>`).join('');
    const current = cleanDealerCode(binInput.value);
    const currentBin = merged.find((row) => row.binLocation === current);
    if (merged.length === 1) {
      if (!currentBin) binInput.value = '';
      if (hint) hint.textContent = `Select Source Bin Location: ${merged[0].binLocation} — Available: ${merged[0].availableQty}.`;
    } else if (merged.length > 1) {
      if (!currentBin) binInput.value = '';
      if (hint) hint.textContent = `Select Source Bin Location: ${merged.map((row) => `${row.binLocation} — Available: ${row.availableQty}`).join(' | ')}`;
      binInput.focus();
    } else {
      binInput.value = '';
      const eligibility = data.stockEligibility || {};
      if (hint) hint.textContent = Number(eligibility.upiTrackedAvailableQty || 0) > 0
        ? 'Available stock is individually UPI-tracked. Scan the eligible UPI / QR code to move it.'
        : 'No available non-UPI stock was found for this part.';
    }
    updateScanTypeFields(form);
    return merged;
  }

  function renderPartStockSummary(summary) {
    const node = $('#scanPartSummary');
    if (!node || !summary) return;
    state.lastStockSummaryPart = summary.partNumber;
    node.hidden = false;
    node.textContent = `${summary.partNumber} | Inward ${wholeNumber(summary.inwardQty)} | Outward ${wholeNumber(summary.outwardQty)} | Fitted ${wholeNumber(summary.fittedQty)} | Damage ${wholeNumber(summary.damageQty)} | Available ${wholeNumber(summary.availableQty)}`;
  }

  function scanStockDealerCode() {
    return cleanDealerCode($('#barcodeScanForm [name="dealerCode"]')?.value || currentDealerCode());
  }

  async function refreshPartStockSummary(scan = {}) {
    const partNumber = scan.partNumber || scan.part || state.lastStockSummaryPart;
    const dealerCode = cleanDealerCode(scan.dealerCode || scanStockDealerCode());
    if (!partNumber || !dealerCode || dealerCode !== scanStockDealerCode()) return;
    const requestId = (state.partSummaryRequestId || 0) + 1;
    state.partSummaryRequestId = requestId;
    const query = new URLSearchParams({ dealerCode, partNumber });
    if (scan.auditId) query.set('auditId', scan.auditId);
    const summary = await api(`/api/scans/part-summary?${query}`);
    if (requestId === state.partSummaryRequestId && dealerCode === scanStockDealerCode()) renderPartStockSummary(summary);
  }

  function ensureScanBinReady(dealerCode, binLocation, scanType = 'INWARD', source = 'barcode') {
    const key = scanBinValidationScopeKey(dealerCode, binLocation, scanType, source);
    const cached = state.scanBinValidationRequests.get(key);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.result);
    if (cached?.promise) return cached.promise;
    const normalizedBin = cleanDealerCode(binLocation);
    const entry = { result: null, expiresAt: 0, promise: null };
    const request = api('/api/scans/resolve-bin', { method: 'POST', timeoutMs: 8000,
      body: { dealerCode, auditId: activeAuditIdForDealer(dealerCode), binLocation: normalizedBin, scanType, source } })
      .then(result => {
        entry.result = result;
        entry.expiresAt = Date.now() + 300000;
        return result;
      })
      .catch(error => {
        if (state.scanBinValidationRequests.get(key) === entry) state.scanBinValidationRequests.delete(key);
        throw error;
      })
      .finally(() => { entry.promise = null; });
    entry.promise = request;
    state.scanBinValidationRequests.set(key, entry);
    return request;
  }

  function scanBinValidationScopeKey(dealerCode, binLocation, scanType = 'INWARD', source = 'barcode') {
    const user = state.user || {};
    const identity = clean(user.id || user.username || user.email || user.loginId || '').toLowerCase();
    const role = normalizeUiRole(user.role);
    const permission = state.effectiveAccess?.['function:scan-bin-create']?.create === true ? 'create' : 'scan';
    return `${cleanDealerCode(dealerCode)}|${activeAuditIdForDealer(dealerCode)}|${identity}|${role}|${permission}|${cleanDealerCode(binLocation)}|${scanType}|${source}`;
  }

  function binValidationKey(dealerCode, binLocation, source = 'barcode') {
    return scanBinValidationScopeKey(dealerCode, binLocation, 'INWARD', source);
  }

  function validateScanBinForForm(form, fieldName, stateName, update) {
    if (!form || form.elements.type.value !== 'INWARD') return Promise.resolve(false);
    const binLocation = cleanDealerCode(form.elements[fieldName].value);
    const dealerCode = cleanDealerCode(form.elements.dealerCode.value);
    const source = fieldName === 'binLocation' ? 'barcode' : 'manual';
    const key = binValidationKey(dealerCode, binLocation, source);
    if (!binLocation || !dealerCode) {
      state[stateName] = '';
      update(form);
      return Promise.resolve(false);
    }
    const pendingKey = scanBinValidationScopeKey(dealerCode, binLocation, 'INWARD', source);
    if (state[stateName] === key) {
      update(form);
      return Promise.resolve(true);
    }
    if (state[`${stateName}PendingKey`] === pendingKey && state[`${stateName}Pending`]) {
      return state[`${stateName}Pending`];
    }
    state[stateName] = '';
    if (fieldName === 'binLocation') {
      state.barcodeBinValidationError = '';
      state.barcodeBinValidationPending = true;
      state.barcodeBinValidationPendingKey = key;
    }
    update(form);
    const request = ensureScanBinReady(dealerCode, binLocation, 'INWARD', source)
      .then(result => {
        if (fieldName === 'binLocation') state.barcodeBinValidationError = '';
        if (binValidationKey(form.elements.dealerCode.value, form.elements[fieldName].value, source) !== key) return false;
        state[stateName] = result.valid ? key : '';
        return Boolean(result.valid);
      })
      .catch(error => {
        if (binValidationKey(form.elements.dealerCode.value, form.elements[fieldName].value, source) === key) {
          state[stateName] = '';
          if (fieldName === 'binLocation') state.barcodeBinValidationError = error.message;
          else toast(error.message, 'error');
        }
        return false;
      })
      .finally(() => {
        if (fieldName === 'binLocation' && state.barcodeBinValidationPendingKey === key) {
          state.barcodeBinValidationPending = false;
          state.barcodeBinValidationPendingKey = '';
        }
        if (state[`${stateName}Pending`] === request) {
          state[`${stateName}Pending`] = null;
          state[`${stateName}PendingKey`] = '';
        }
        update(form);
      });
    state[`${stateName}PendingKey`] = pendingKey;
    state[`${stateName}Pending`] = request;
    return request;
  }

  async function validateManualSourceBin(form = $('#manualScanForm')) {
    return validateScanBinForForm(form, 'bin', 'validatedManualBin', updateScanTypeFields);
  }

  async function validateBarcodeSourceBin(form = $('#barcodeScanForm')) {
    return validateScanBinForForm(form, 'binLocation', 'validatedBarcodeBin', updateBarcodeWorkspace);
  }

  function updateBarcodeWorkspace(form = $('#barcodeScanForm')) {
    if (!form) return;
    syncScanTypeButtons(form.elements.type.value);
    updateLocalPartScanMode(form);
    if (form.elements.type.value === 'LOCAL_PART') return;
    const bin = cleanDealerCode(form.elements.binLocation.value || '');
    const fitted = form.elements.type.value === 'FITTED';
    const autoOutward = ['OUTWARD', 'FITTED'].includes(form.elements.type.value);
    form.elements.binLocation.readOnly = autoOutward;
    form.elements.binLocation.placeholder = autoOutward ? 'Auto-detected from scanned QR / UPI' : 'Select, type or scan bin';
    $('#clearBarcodeBin')?.classList.toggle('hidden', autoOutward);
    $('#barcodeBinLabel small').textContent = autoOutward ? 'Auto-detected from QR / UPI. Part-only entry asks for its source bin.' : 'Enter / Scan bin first (Mandatory)';
    $('#barcodeBinStep small').textContent = autoOutward ? 'Auto-detected from QR / UPI' : 'Enter / Scan bin first (Mandatory)';
    form.elements.binLocation.required = !autoOutward;
    form.elements.binLocation.disabled = autoOutward;
    const inward = form.elements.type.value === 'INWARD';
    const binReady = Boolean(bin) && state.validatedBarcodeBin === binValidationKey(form.elements.dealerCode.value, bin, 'barcode');
    form.elements.rawScan.disabled = inward && !binReady;
    form.elements.part.disabled = inward ? !binReady : !bin && !autoOutward;
    $$('button[type="submit"], #saveBarcodeManualScan', form).forEach(button => { button.disabled = inward && !binReady; });
    $('#barcodeBinLabel')?.classList.toggle('hidden', autoOutward);
    $('#barcodeBinStep')?.classList.toggle('hidden', autoOutward);
    $('#barcodeScanStep b').textContent = autoOutward ? '2' : '3';
    form.elements.part.readOnly = false;
    form.elements.part.required = false;
    form.elements.part.placeholder = autoOutward ? 'Enter part number or scan its barcode / QR' : bin ? 'Enter part number' : 'Select source bin first';
    form.elements.regdNo.required = fitted;
    form.elements.jobCardNo.required = fitted;
    $('#barcodeBinLabel')?.classList.toggle('source-bin-missing', !bin && !autoOutward);
    $('#barcodeBinLabel .required-mark')?.classList.toggle('hidden', autoOutward);
    $('#barcodeBinStep')?.classList.toggle('missing', !bin && !autoOutward);
    const status = $('#barcodeBinReady');
    if (status) {
      status.textContent = autoOutward ? 'Auto-detected from scanned QR / UPI' : bin && (!inward || binReady) ? `Bin ${bin} Active – Ready for Scan` : (inward && bin ? state.barcodeBinValidationError || (state.barcodeBinValidationPending ? 'Validating bin location...' : 'Press Enter to activate this bin') : 'Enter bin location first');
      status.classList.toggle('ready', autoOutward || (inward ? binReady : Boolean(bin)));
    }
    setText('barcodeCurrentBin', bin || '—');
  }

  function syncScanTypeButtons(value) {
    const current = String(value || '').toUpperCase();
    $$('.scan-type-button').forEach((button) => {
      const active = button.dataset.scanType === current;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }

  function setManualEntryTab(tab, options = {}) {
    const local = tab === 'local';
    $('#excelStockUploadPanel')?.setAttribute('hidden', '');
    $('#excelStockUploadTab')?.classList.remove('active');
    $('#excelStockUploadTab')?.setAttribute('aria-selected', 'false');
    const entry = $('#localPartEntry');
    const localPane = $('#localPartEntryTab');
    const regularPane = $('#regularPartEntryTab');
    const form = $('#barcodeScanForm');
    $('#regularPartTab')?.classList.toggle('active', !local);
    $('#regularPartTab')?.setAttribute('aria-selected', String(!local));
    $('#localPartTab')?.classList.toggle('active', local);
    $('#localPartTab')?.setAttribute('aria-selected', String(local));
    if (regularPane) regularPane.hidden = local;
    if (localPane) localPane.hidden = !local;
    if (entry && local && localPane && entry.parentElement !== localPane) localPane.appendChild(entry);
    if (entry && !local && entry.parentElement === localPane) $('#barcodeEntry')?.before(entry);
    if (entry) {
      entry.hidden = !local;
      entry.inert = !local;
      entry.setAttribute('aria-hidden', String(!local));
      entry.classList.toggle('active', local);
    }
    if (!local || options.initialize === false || !form || !entry) return;
    const dealerCode = form.elements.dealerCode.value;
    const localForm = $('#localPartForm');
    if (localForm.elements.dealerCode.value !== dealerCode) resetLocalPartForm({ dealerCode });
    setDealerSelectValue(localForm.elements.dealerCode, dealerCode);
    if (!localForm.elements.binLocation.value && form.elements.binLocation.value) {
      localForm.elements.binLocation.value = cleanDealerCode(form.elements.binLocation.value);
    }
    const localPartNumber = localForm.elements.partNumber;
    if (localPartNumber) localPartNumber.disabled = !clean(localForm.elements.binLocation.value);
    syncLocalPartFormIdentity();
    const scope = `${dealerCode}|${activeAuditIdForScope()}`;
    if (state.localPartScanScope !== scope) {
      state.localPartScanScope = scope;
      const filter = $('#localPartHistoryFilters [name="dealerCode"]');
      if (filter) setDealerSelectValue(filter, dealerCode);
      if (dealerCode) loadLocalPartHistory({ page: 1 }).catch(error => toast(error.message, 'error'));
    }
    if (options.focus !== false) requestAnimationFrame(() => (localPartNumber?.disabled ? localForm.elements.binLocation : localPartNumber)?.focus({ preventScroll: true }));
  }

  function updateLocalPartScanMode(form) {
    const local = form.elements.type.value === 'LOCAL_PART';
    const wasLocal = form.dataset.localPartScanMode === 'true';
    form.dataset.localPartScanMode = String(local);
    if ($('#regularPartTab')) $('#regularPartTab').disabled = local;
    if (local) setManualEntryTab('local', { initialize: false });
    else if (wasLocal) setManualEntryTab('regular', { initialize: false });
    const panel = $('#localPartEntry');
    if (!panel) return;
    const barcodeInput = $('#barcodeEntry .barcode-input-panel');
    if (barcodeInput) barcodeInput.hidden = local;
    const workflow = $('#barcodeEntry .barcode-workflow');
    if (workflow) workflow.hidden = local;
    const history = $('#scan .scan-history-card');
    if (history) history.hidden = local;
    if (!local) {
      if ($('#localPartTab')?.getAttribute('aria-selected') !== 'true') state.localPartScanScope = '';
      return;
    }
    clearTimeout(form.elements.rawScan.autoSaveTimer);
    form.elements.rawScan.disabled = true;
    form.elements.binLocation.disabled = true;
    form.elements.binLocation.required = false;
    $('#barcodeBinLabel')?.classList.add('hidden');
    $('#clearBarcodeBin')?.classList.add('hidden');
    $('#scanPartSummary').hidden = true;
    $('#barcodeBinReady').textContent = 'Local Part entry — enter quantity, description, MRP and DLC.';
    $('#barcodeBinReady').classList.add('ready');
    setText('barcodeCurrentBin', 'Not required');
    const dealerCode = form.elements.dealerCode.value;
    const localForm = $('#localPartForm');
    if (localForm.elements.dealerCode.value !== dealerCode) resetLocalPartForm({ dealerCode });
    if (!localForm.elements.binLocation.value && form.elements.binLocation.value) {
      localForm.elements.binLocation.value = cleanDealerCode(form.elements.binLocation.value);
    }
    if (localForm.elements.partNumber) localForm.elements.partNumber.disabled = !clean(localForm.elements.binLocation.value);
    setDealerSelectValue(localForm.elements.dealerCode, dealerCode);
    syncLocalPartFormIdentity();
    const scope = `${dealerCode}|${activeAuditIdForScope()}`;
    if (state.localPartScanScope !== scope) {
      state.localPartScanScope = scope;
      const filter = $('#localPartHistoryFilters [name="dealerCode"]');
      if (filter) setDealerSelectValue(filter, dealerCode);
      if (dealerCode) loadLocalPartHistory({ page: 1 }).catch(error => toast(error.message, 'error'));
    }
  }

  function acceptBarcodeBinQr(raw, target = $('#barcodeRaw')) {
    const parsed = parseRawScanText(raw);
    const bin = cleanDealerCode(parsed.binLocation || '');
    if (!bin) return false;
    const form = $('#barcodeScanForm');
    const hasPart = validPartText(parsed.partNumber || '');
    if (['OUTWARD', 'FITTED'].includes(form.elements.type.value) && !hasPart) {
      if (target === $('#barcodeRaw')) target.value = '';
      return true;
    }
    form.elements.binLocation.value = bin;
    localStorage.setItem(BARCODE_LAST_BIN_KEY, bin);
    if (hasPart) {
      form.elements.part.value = normalizePartText(parsed.partNumber);
      setLivePill('barcodeReadyStatus', `QR: ${normalizePartText(parsed.partNumber)} | Bin ${bin}`, true);
    } else if (target === $('#barcodeRaw')) target.value = '';
    updateScanTypeFields(form);
    validateBarcodeSourceBin(form).then(() => { if (!form.elements.rawScan.disabled) form.elements.rawScan.focus(); }).catch(console.warn);
    playScanTone('success');
    return !hasPart;
  }

  async function loadBarcodeManualOutwardBins(form = $('#barcodeScanForm')) {
    if (!form) return [];
    const stockMovement = ['OUTWARD', 'FITTED', 'DAMAGE'].includes(String(form.elements.type?.value || '').toUpperCase());
    const status = $('#barcodePartLocationStatus');
    const partNumber = normalizePartText(form.elements.part?.value || '');
    const dealerCode = cleanDealerCode(form.elements.dealerCode?.value || '');
    if (!stockMovement || !partNumber || !dealerCode) return [];
    if (status) status.textContent = 'Loading eligible source bins…';
    const resolved = await api(`/api/scans/resolve-code?${new URLSearchParams({ dealerCode, rawValue: partNumber,
      barcodeFormat: 'UNKNOWN', entryMode: 'manual' })}`);
    if (normalizePartText(form.elements.part?.value || '') !== partNumber) return [];
    const requestedQty = Number(form.elements.qty.value || 1);
    const manualByBin = new Map((resolved.binOptions || []).map((bin) => [cleanDealerCode(bin.binLocation), Number(bin.availableQty || 0)]));
    const upiByBin = new Map((resolved.stockEligibility?.upiTrackedBins || []).map((bin) => [cleanDealerCode(bin.binLocation), Number(bin.availableQty || 0)]));
    const physicalBins = resolved.stockEligibility?.physicalBins || [];
    const bins = physicalBins.filter((bin) => Number(bin.availableQty || 0) >= requestedQty).map((bin) => {
      const binLocation = cleanDealerCode(bin.binLocation);
      const manualQty = manualByBin.get(binLocation) || 0;
      const upiQty = upiByBin.get(binLocation) || 0;
      return { ...bin, binLocation, manualQty, upiQty,
        label: `${binLocation} — ${manualQty ? `${manualQty} manual` : ''}${manualQty && upiQty ? ' | ' : ''}${upiQty ? `${upiQty} UPI-tracked` : ''} available` };
    });
    if (!bins.length) {
      const eligibility = resolved.stockEligibility || {};
      if (status) status.textContent = Number(eligibility.upiTrackedAvailableQty || 0) > 0
        ? 'This stock is individually UPI-tracked. Scan its unique QR / UPI in the Scan Barcode / QR box.'
        : 'No eligible stock is available for this dealer and audit.';
      return [];
    }
    const scope = `${dealerCode}|${partNumber}|${requestedQty}`;
    if (state.barcodeManualBinPromptScope === scope) return bins;
    state.barcodeManualBinPromptScope = scope;
    const selectedBin = await window.DakshSkuBinPicker.choose(bins, partNumber);
    if (normalizePartText(form.elements.part?.value || '') !== partNumber) return [];
    if (!selectedBin) {
      state.barcodeManualBinPromptScope = '';
      if (status) status.textContent = 'Select a source bin to continue with Manual Outward.';
      return bins;
    }
    form.elements.binLocation.value = selectedBin;
    form.dataset.manualOutwardBin = selectedBin;
    const selected = bins.find((bin) => bin.binLocation === selectedBin);
    form.dataset.manualOutwardRequiresUpi = selected?.manualQty >= requestedQty ? '' : 'true';
    if (status) status.textContent = form.dataset.manualOutwardRequiresUpi
      ? `Selected bin ${selectedBin} contains UPI-tracked stock. Scan its unique QR / UPI in the Scan Barcode / QR box.`
      : `Source bin selected: ${selectedBin}. Stock will be deducted only from this bin.`;
    return bins;
  }

  async function saveBarcodeManualScan() {
    const form = $('#barcodeScanForm');
    if (!form || state.barcodeAutoSaving) return;
    if (form.elements.type.value === 'LOCAL_PART') { $('#localPartSaveBtn').click(); return; }
    // If a UPI / QR is present, the Manual Save button must not turn it into a
    // part-only movement. Submit the exact scanned identity through the same
    // automatic barcode route used by a physical scanner.
    const rawScan = String(form.elements.rawScan?.value || '').trim();
    const parsedRaw = rawScan ? parseRawScanText(rawScan) : null;
    if (rawScan && parsedRaw?.upiId) {
      fillBarcodePartFromRaw();
      scheduleBarcodeAutosave(0);
      return;
    }
    const stockMovement = ['OUTWARD', 'FITTED'].includes(form.elements.type.value);
    const quantity = Number(form.elements.qty.value);
    if (!form.elements.dealerCode.value || !form.elements.part.value.trim() || !Number.isInteger(quantity) || quantity < 1) {
      toast('Dealer, part number and a positive whole-number quantity are required.', 'error');
      return;
    }
    if (!stockMovement && !form.elements.binLocation.value.trim()) {
      toast('Please select or scan Source Bin Location first.', 'error');
      form.elements.binLocation.focus();
      return;
    }
    let sourceBin = form.elements.binLocation.value;
    if (stockMovement) {
      state.barcodeAutoSaving = true;
      $('#saveBarcodeManualScan').disabled = true;
      try {
        const resolved = await api(`/api/scans/resolve-code?${new URLSearchParams({ dealerCode: form.elements.dealerCode.value,
          rawValue: form.elements.part.value.trim(), barcodeFormat: 'UNKNOWN', entryMode: 'manual' })}`);
        const requestedQty = Number(form.elements.qty.value);
        const manualBins = (resolved.binOptions || []).filter(bin => Number(bin.availableQty) >= requestedQty);
        const selectedBin = cleanDealerCode(form.dataset.manualOutwardBin || form.elements.binLocation.value || '');
        const manualBin = manualBins.find(bin => cleanDealerCode(bin.binLocation) === selectedBin);
        const physicalBin = (resolved.stockEligibility?.physicalBins || []).find(bin => cleanDealerCode(bin.binLocation) === selectedBin);
        if (!selectedBin) {
          await loadBarcodeManualOutwardBins(form);
          toast('Choose the source bin in the popup before saving outward.', 'error');
          return;
        }
        if (!manualBin) {
          if (physicalBin) {
            sourceBin = selectedBin;
          } else {
            toast('The selected bin no longer has eligible stock. Select a current source bin.', 'error');
            form.dataset.manualOutwardBin = '';
            form.elements.binLocation.value = '';
            state.barcodeManualBinPromptScope = '';
            await loadBarcodeManualOutwardBins(form);
            return;
          }
        } else sourceBin = selectedBin;
      } catch (error) {
        toast(error.message || 'Could not resolve source stock.', 'error');
        return;
      } finally {
        state.barcodeAutoSaving = false;
        $('#saveBarcodeManualScan').disabled = false;
      }
    }
    // Adapt the screen to the proven manual-save path, including its duplicate
    // confirmation, master validation and permission checks. The clone is detached.
    const manualForm = $('#manualScanForm').cloneNode(true);
    ['dealerCode', 'type', 'part', 'qty', 'regdNo', 'jobCardNo', 'partName', 'category', 'mrp', 'dlc'].forEach((name) => {
      manualForm.elements[name].value = form.elements[name].value;
    });
    manualForm.elements.bin.value = sourceBin;
    manualForm.elements.rawScan.value = '';
    manualForm.elements.part.disabled = false;
    if (form.elements.type.value === 'INWARD') state.validatedManualBin = state.validatedBarcodeBin;
    manualForm.elements.regdNo.disabled = false;
    manualForm.elements.jobCardNo.disabled = false;
    clearTimeout(form.elements.rawScan.autoSaveTimer);
    state.barcodeAutoSaving = true;
    $('#saveBarcodeManualScan').disabled = true;
    try {
      const result = await submitScan(manualForm, { confirmBeforeSave: false });
      if (result?.scan) fillPart(form, {
        ...result.scan,
        partName: result.scan.partDescription || result.scan.partName,
        category: result.scan.category || result.scan.productCategory
      });
      if (!manualForm.elements.part.value) resetBarcodeScanFields(form);
    } finally {
      state.barcodeAutoSaving = false;
      $('#saveBarcodeManualScan').disabled = false;
      focusNextBarcodeField();
      drainBarcodeCaptures();
    }
  }

  function restoreBarcodeScanDefaults() {
    const form = $('#barcodeScanForm');
    if (!form) return;
    if (['OUTWARD', 'FITTED'].includes(form.elements.type.value)) form.elements.binLocation.value = '';
    $('#barcodeDeviceId').value = ensureDeviceId();
    $('[name="qty"]', form).value = $('[name="qty"]', form).value || 1;
    const savedBin = localStorage.getItem(BARCODE_LAST_BIN_KEY) || '';
    if (savedBin && !$('[name="binLocation"]', form).value) {
      $('[name="binLocation"]', form).value = savedBin;
      const dealerCode = cleanDealerCode(form.elements.dealerCode.value);
      const validatedKey = binValidationKey(dealerCode, savedBin);
      const cached = state.scanBinValidationRequests.get(scanBinValidationScopeKey(dealerCode, savedBin, 'INWARD', 'barcode'));
      if (cached?.result?.valid && cached.expiresAt > Date.now()) state.validatedBarcodeBin = validatedKey;
    }
    updateScanTypeFields(form);
    if (!state.validatedBarcodeBin) validateBarcodeSourceBin(form).catch(console.warn);
    setLivePill('barcodeAutoSaveStatus', 'Auto Save: ON', true);
  }

  function fillBarcodePartFromRaw() {
    const form = $('#barcodeScanForm');
    const raw = $('#barcodeRaw')?.value || '';
    const parsed = parseRawScanText(raw);
    if (parsed.partNumber) $('[name="part"]', form).value = parsed.partNumber;
    if (parsed.qty) $('[name="qty"]', form).value = parsed.qty || 1;
    return parsed;
  }

  function resetBarcodeScanFields(form, normalized = {}, expectedRaw = '') {
    const rawInput = $('textarea[name="rawScan"]', form);
    const rawStillCurrent = !expectedRaw || !normalizePartText(rawInput?.value || '') || normalizePartText(rawInput?.value || '') === normalizePartText(expectedRaw);
    if (rawStillCurrent) {
      if (rawInput) rawInput.value = '';
      $('[name="part"]', form).value = '';
      $('[name="qty"]', form).value = 1;
      if (form.elements.moq) form.elements.moq.value = '';
      form.dataset.moqPart = '';
      form.dataset.manualQuantityPart = '';
      updateBarcodeManualPartWidth(form);
    $$('.suggest-menu', $('#regularPartEntryTab')).forEach((menu) => { menu.innerHTML = ''; menu.style.display = 'none'; });
    } else {
      fillBarcodePartFromRaw();
    }
    const scanType = String($('[name="type"]', form)?.value || normalized.scanType || normalized.type || '').toUpperCase();
    if (['OUTWARD', 'FITTED'].includes(scanType)) {
      form.elements.binLocation.value = '';
      localStorage.removeItem(BARCODE_LAST_BIN_KEY);
    }
    if (['OUTWARD', 'FITTED'].includes(scanType)) {
      const status = $('#barcodePartLocationStatus');
      if (status) {
        status.dataset.lookupDone = 'false';
        status.dataset.lookupPart = '';
        status.textContent = '';
      }
    }
    $('#barcodeDeviceId').value = ensureDeviceId();
    updateScanTypeFields(form);
    if (rawStillCurrent) window.DAKSH_NAV?.markClean(form);
    return rawStillCurrent;
  }

  function focusNextBarcodeField() {
    if ($('#barcodeScanForm')?.elements.type.value === 'LOCAL_PART') { $('#localPartForm [name="partNumber"]')?.focus(); return; }
    $('#barcodeRaw')?.focus();
  }

  function scheduleBarcodeAutosave(delay = 35) {
    if ($('#barcodeScanForm')?.elements.type.value === 'LOCAL_PART') return;
    const form = $('#barcodeScanForm');
    const input = $('#barcodeRaw');
    const raw = String(input?.value || '').trim();
    if (!form || !raw) return;
    clearTimeout(input.autoSaveTimer);
    input.autoSaveTimer = setTimeout(() => {
      const capturedRaw = String(input.value || '').trim();
      if (!capturedRaw || acceptBarcodeBinQr(capturedRaw)) return;
      const parser = window.DakshScanParser;
      const validation = parser.validateScannerSequence(capturedRaw);
      if (!validation.valid && !validation.requiresIdentityLookup) {
        playScanTone('error');
        toast(`${parser.invalidScannerSequenceTitle}: ${parser.invalidScannerSequenceMessage}`, 'error');
        setLivePill('barcodeReadyStatus', 'Rejected - Ready', false);
        resetBarcodeScanFields(form, {}, capturedRaw);
        focusNextBarcodeField();
        return;
      }
      const bin = normalizePartText(form.elements.binLocation.value || '');
      if (!bin && !['OUTWARD', 'FITTED', 'VERIFICATION'].includes(form.elements.type.value)) {
        playScanTone('error');
        toast('Please select or scan Source Bin Location first.', 'error');
        setLivePill('barcodeReadyStatus', 'Enter Bin Location', false);
        form.elements.binLocation.focus();
        return;
      }
      if (form.elements.type.value === 'FITTED' && (!form.elements.regdNo.value.trim() || !form.elements.jobCardNo.value.trim())) {
        setLivePill('barcodeReadyStatus', 'Enter Regd No and Job Card No to save this QR', false);
        (!form.elements.regdNo.value.trim() ? form.elements.regdNo : form.elements.jobCardNo).focus();
        return;
      }
      fillBarcodePartFromRaw();
      const payload = formObject(form);
      const normalizedRaw = normalizePartText(capturedRaw);
      const key = [payload.dealerCode, bin, payload.type, normalizedRaw].join('|');
      if (state.barcodeLastCaptureKey === key && Date.now() - state.barcodeLastAt < 3000) {
        setLivePill('barcodeReadyStatus', 'Duplicate blocked', false);
        playScanTone('error');
        toast('This barcode / QR was just scanned. Check the previous scan result.', 'error');
        resetBarcodeScanFields(form);
        return;
      }
      state.barcodeLastCaptureKey = key;
      state.barcodeLastRaw = normalizedRaw;
      state.barcodeLastAt = Date.now();
      state.barcodeCaptureQueue.push({ payload, raw: capturedRaw });
      // Free the physical input immediately, so the next USB capture cannot be
      // appended to an in-flight scan. Each snapshot still uses submitScan.
      input.value = '';
      form.elements.part.value = '';
      form.elements.qty.value = 1;
      drainBarcodeCaptures();
    }, delay);
  }

  async function drainBarcodeCaptures() {
    if (state.barcodeAutoSaving) return;
    const form = $('#barcodeScanForm');
    state.barcodeAutoSaving = true;
    try {
      while (state.barcodeCaptureQueue.length) {
        const capture = state.barcodeCaptureQueue.shift();
        setStatusPill('barcodeReadyStatus', 'Saving...', 'yellow');
        await submitScan(form, { backgroundRefresh: true, expectedRaw: capture.raw, payload: capture.payload });
      }
    } catch (error) {
      playScanTone('error');
      toast(error.message || 'Scan could not be saved', 'error');
    } finally {
      state.barcodeAutoSaving = false;
    }
  }

  function labelEndpoint() {
    return $('#labelMode').value === 'bin' ? '/api/qr/generate-bin-labels' : '/api/qr/generate-part-labels';
  }

  function renderLabelPreview(items = []) {
    setLivePill('labelPreviewCount', `${items.length} labels`, items.length > 0);
    const body = $('#labelPreviewRows');
    body.innerHTML = items.length ? items.map((item) => `
      <tr>
        <td>${item.partNumber ? partLink(item.partNumber) : escapeHtml(item.binLocation || item.binCode)}</td>
        <td>${escapeHtml(item.partDescription || item.binName || '')}</td>
        <td>${escapeHtml(item.category || '')}</td>
        <td>${escapeHtml(item.binLocation || item.binCode || '')}</td>
        <td>${escapeHtml(item.dealerCode || '')}</td>
        <td>${escapeHtml(item.qty || '')}</td>
      </tr>
    `).join('') : '<tr><td colspan="6" class="muted">No labels previewed yet.</td></tr>';
    $('#labelPrintArea').innerHTML = items.map((item) => `
      <div class="label-preview-card">
        <img src="${escapeHtml(item.dataUrl || '')}" alt="">
        <div>
          <strong>${item.partNumber ? partLink(item.partNumber) : escapeHtml(item.binLocation || item.binCode)}</strong>
          <span>${escapeHtml(item.partDescription || item.binName || '')}</span>
          <span>BIN: ${escapeHtml(item.binLocation || item.binCode || '')}</span>
          <span>${escapeHtml(item.category || '')} ${item.dealerCode ? `| Dealer: ${escapeHtml(item.dealerCode)}` : ''}</span>
        </div>
      </div>
    `).join('');
  }

  async function previewLabels() {
    const payload = labelOptions('json');
    const data = await api(labelEndpoint(), { method: 'POST', body: payload });
    renderLabelPreview(data.items || []);
    return data.items || [];
  }

  async function downloadLabels(format) {
    const endpoint = labelEndpoint();
    const names = {
      pdf: $('#labelMode').value === 'bin' ? 'Daksh_Bin_QR_Labels.pdf' : 'Daksh_Part_Labels.pdf',
      excel: $('#labelMode').value === 'bin' ? 'Daksh_Bin_QR_List.xlsx' : 'Daksh_Part_Label_List.xlsx',
      zip: $('#labelMode').value === 'bin' ? 'Daksh_Bin_QR_PNG.zip' : 'Daksh_Part_Label_QR_PNG.zip'
    };
    await downloadPost(endpoint, labelOptions(format), names[format]);
  }

  async function printLabels() {
    await previewLabels();
    document.body.classList.add('print-labels');
    window.print();
    setTimeout(() => document.body.classList.remove('print-labels'), 500);
  }

  let accessControlState = { policy: { roles: {}, users: {} }, resources: [], actions: [], users: [], assignments: [], expanded: {}, loading: false, error: '' };
  function setAccessControlMessage(message = '', type = '') { const node = $('#accessControlMessage'); if (!node) return; node.textContent = message; node.className = `form-message ${type}`.trim(); }
  function setupAccessPermissionColumnResize() {
    const table = $('#accessPermissionRows')?.closest('table');
    if (!table || table.dataset.columnResizeBound === 'true') return;
    table.dataset.columnResizeBound = 'true';
    const key = `daksh_access_permission_column_widths_${state.user?.id || 'super-admin'}`;
    let saved = [];
    try { saved = JSON.parse(storageGet(key) || '[]'); } catch (_) { saved = []; }
    const headers = Array.from(table.querySelectorAll('thead th'));
    const widths = headers.map((header, index) => Math.max(index === 0 ? 220 : 108, Number(saved[index]) || header.getBoundingClientRect().width));
    const apply = () => { headers.forEach((header, index) => { header.style.width = `${widths[index]}px`; }); table.style.width = `${widths.reduce((total, width) => total + width, 0)}px`; };
    apply();
    headers.forEach((header, index) => {
      header.classList.add('access-resizable-column');
      const handle = document.createElement('span'); handle.className = 'access-column-resize-handle'; handle.title = 'Drag to resize this column'; handle.setAttribute('aria-hidden', 'true'); header.append(handle);
      handle.addEventListener('pointerdown', event => {
        event.preventDefault(); event.stopPropagation(); const startX = event.clientX, startWidth = widths[index]; handle.setPointerCapture?.(event.pointerId);
        const move = pointer => { widths[index] = Math.max(index === 0 ? 180 : 82, startWidth + pointer.clientX - startX); apply(); };
        const finish = () => { document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', finish); storageSet(key, JSON.stringify(widths.map(Math.round))); };
        document.addEventListener('pointermove', move); document.addEventListener('pointerup', finish, { once: true });
      });
    });
  }
  function accessTarget() { return $('#accessUserSelect')?.value || $('#accessRoleSelect')?.value || 'admin'; }
  function accessBucket() { return $('#accessUserSelect')?.value ? 'users' : 'roles'; }
  function accessOverrides() { const bucket = accessBucket(); const key = accessTarget(); return accessControlState.policy[bucket]?.[key] || {}; }
  function renderAccessPermissions() {
    const search = String($('#accessSearch')?.value || '').toLowerCase(), overrides = accessOverrides(), actions = ['show','view','create','edit','delete','import','export','print','approve','price'];
    const selectedUserId = $('#accessUserSelect')?.value || '';
    const selectedUser = selectedUserId ? accessControlState.users.find(user => String(user.id) === String(selectedUserId)) : null;
    const selectedRole = selectedUser ? normalizeUiRole(selectedUser.role) : ($('#accessRoleSelect')?.value || 'admin');
    const roleOverrides = accessControlState.policy.roles?.[selectedRole] || {};
    const matches = r => !search || r.name.toLowerCase().includes(search) || r.key.toLowerCase().includes(search);
    const cell = (resource, action) => {
      if (resource.actions && !resource.actions.includes(action)) return '<td class="muted" aria-label="Not applicable">—</td>';
      const impliedByImport = resource.id === 'function:recon-excel-upload' && ['show', 'view'].includes(action) && overrides[resource.id]?.import === true;
      const inherited = roleOverrides[resource.id]?.[action];
      const checked = selectedUserId && typeof inherited === 'boolean' ? inherited : overrides[resource.id]?.[action] === true;
      const roleControlsAction = Boolean(selectedUserId) && typeof inherited === 'boolean';
      const disabled = impliedByImport || roleControlsAction;
      const title = impliedByImport ? 'Granted by Import permission' : roleControlsAction ? 'Controlled by the selected role and applied to all users with that role' : '';
      return `<td><input type="checkbox" aria-label="${escapeHtml(action)} ${escapeHtml(resource.name)}" data-access-resource="${escapeHtml(resource.id)}" data-access-action="${action}" ${checked || impliedByImport ? 'checked' : ''} ${disabled ? `disabled title="${escapeHtml(title)}"` : ''}></td>`;
    };
    const moduleRows = accessControlState.resources.filter(r => r.kind === 'module' || r.kind === 'tab');
    const hasHierarchy = accessControlState.resources.some(resource => resource.parentId);
    const rows = (hasHierarchy ? moduleRows.filter(module => matches(module) || accessControlState.resources.some(child => child.parentId === module.id && matches(child))).map(module => {
      const children = accessControlState.resources.filter(child => child.parentId === module.id && matches(child)); const expanded = search || accessControlState.expanded[module.id] !== false;
      return `<tr class="access-module-row"><td colspan="11"><button class="btn light" type="button" data-access-toggle="${escapeHtml(module.id)}" aria-expanded="${expanded}">${expanded ? '▾' : '▸'} ${escapeHtml(module.name)}</button><small class="muted"> Main module</small></td></tr>${expanded ? children.map(resource => `<tr class="access-child-row"><td><strong>${escapeHtml(resource.name)}</strong><small class="muted">${resource.kind === 'report' ? 'Report' : 'Function'}${overrides[resource.id] ? ' · override' : ' · inherited/default'}</small></td>${actions.map(action => cell(resource, action)).join('')}</tr>`).join('') : ''}`;
    }).join('') : accessControlState.resources.filter(matches).map(resource => `<tr><td><strong>${escapeHtml(resource.name)}</strong><small class="muted">${escapeHtml(resource.kind)}${overrides[resource.id] ? ' · override' : ' · inherited/default'}</small></td>${actions.map(action => cell(resource, action)).join('')}</tr>`).join(''));
    const table = $('#accessPermissionRows'); if (table) table.innerHTML = accessControlState.loading ? '<tr><td colspan="11" class="muted">Loading registered modules and functions…</td></tr>' : rows || `<tr><td colspan="11" class="muted">${search ? 'No registered items match this search. Clear the search to view all permissions.' : 'No permission resources were returned by the server.'}</td></tr>`;
    const reports = accessControlState.resources.filter(r => r.kind === 'report').map(r => `<tr><td><strong>${escapeHtml(r.name)}</strong></td>${['show','view','export','print','approve'].map(action => cell(r, action)).join('')}</tr>`).join('');
    const reportList = $('#accessReportList'); if (reportList) reportList.innerHTML = `<table><thead><tr><th>Report</th><th>Show</th><th>View</th><th>Excel / CSV Export</th><th>PDF / Print</th><th>Verify New Part</th></tr></thead><tbody>${reports || '<tr><td colspan="6" class="muted">No reports registered.</td></tr>'}</tbody></table>`;
    const tabs = moduleRows.map(r => `<tr><td><strong>${escapeHtml(r.name)}</strong></td>${cell(r, 'show')}${cell(r, 'view')}<td>${overrides[r.id]?.show === true && overrides[r.id]?.view === true ? 'Visible' : 'Hidden until Show and View are both selected'}</td></tr>`).join(''); const tabList = $('#accessTabList'); if (tabList) tabList.innerHTML = `<div class="table-wrap"><table><thead><tr><th>Tab</th><th>Show</th><th>View</th><th>Effective status</th></tr></thead><tbody>${tabs}</tbody></table></div>`;
  }
  function renderAccessAssignments() { const node = $('#accessAssignmentRows'); if (!node) return; node.innerHTML = accessControlState.assignments.map(a => `<tr><td>${escapeHtml(a.name || a.username || '-')}<small class="muted">${escapeHtml(a.username || '')}</small></td><td>${escapeHtml(roleDisplayName(a.role))}</td><td><input data-assignment-dealer="${escapeHtml(a.userId)}" value="${escapeHtml((a.dealerCodes || []).join(', '))}" aria-label="Dealer assignment for ${escapeHtml(a.username || '')}"></td><td><input data-assignment-audit="${escapeHtml(a.userId)}" value="${escapeHtml(a.auditId || '')}" aria-label="Audit assignment for ${escapeHtml(a.username || '')}"></td><td><span>${escapeHtml(a.auditStatus || (a.dealerCodes?.length ? 'Assigned' : 'No Active Audit Assigned'))}</span><button class="btn light" data-save-assignment="${escapeHtml(a.userId)}" type="button">Save</button></td></tr>`).join('') || '<tr><td colspan="5" class="muted">No assignments found.</td></tr>'; }
  function renderAccessRoles() { const node = $('#accessRoleRows'); if (!node) return; const roles = ['super_admin', 'admin', 'audit_user', 'mobile_user']; node.innerHTML = roles.map(role => { const users = accessControlState.users.filter(user => normalizeUiRole(user.role) === role); return `<tr><td>${escapeHtml(roleDisplayName(role))}</td><td>${users.length ? users.map(user => escapeHtml(user.name || user.username)).join(', ') : '<span class="muted">No assigned users</span>'}</td><td>${role === 'super_admin' ? 'Always allowed' : 'Denied'}</td></tr>`; }).join(''); }
  function renderAccessPreview(effective, selectedRole, selectedUserId) {
    const node = $('#accessPreviewResult'); if (!node) return;
    const selectedUser = selectedUserId ? accessControlState.users.find(user => String(user.id) === String(selectedUserId)) : null;
    const subject = selectedUser ? `${selectedUser.name || selectedUser.username} (${roleDisplayName(selectedUser.role)})` : `${roleDisplayName(selectedRole)} role default`;
    const modules = accessControlState.resources.filter(resource => resource.kind === 'module' || resource.kind === 'tab').filter(resource => effective[resource.id]?.show && effective[resource.id]?.view);
    const content = modules.map(module => {
      const moduleChildren = accessControlState.resources.filter(resource => resource.parentId === module.id);
      const children = moduleChildren.map(resource => {
        const permissions = effective[resource.id] || {}; const actions = Object.entries(permissions).filter(([, allowed]) => allowed).map(([action]) => action.replace(/^./, letter => letter.toUpperCase()));
        return actions.length ? `<li><strong>${escapeHtml(resource.name)}</strong><span>${escapeHtml(actions.join(', '))}</span></li>` : '';
      }).filter(Boolean).join('');
      const hiddenChildren = moduleChildren.filter(resource => !Object.values(effective[resource.id] || {}).some(Boolean)).map(resource => resource.name);
      return `<section><h4>${escapeHtml(module.name)} <small class="access-preview-will-show">Will show</small></h4>${children ? `<ul>${children}</ul>` : '<p class="muted">Module access only; no child function is currently allowed.</p>'}${hiddenChildren.length ? `<p class="access-preview-will-hide">Will hide: ${escapeHtml(hiddenChildren.join(', '))}</p>` : ''}</section>`;
    }).join('');
    const hiddenModules = accessControlState.resources.filter(resource => resource.kind === 'module' || resource.kind === 'tab').filter(resource => !(effective[resource.id]?.show && effective[resource.id]?.view)).map(resource => resource.name);
    const previewModule = modules.find(module => module.id === 'tab:scan') || modules.find(module => accessControlState.resources.some(resource => resource.parentId === module.id)) || modules[0];
    const visualNavigation = previewModule ? `<section class="access-preview-shell" aria-label="Visual navigation preview"><aside><span class="access-preview-brand">DAKSH</span>${modules.map(module => `<div class="access-preview-nav-item${module === previewModule ? ' active' : ''}">${escapeHtml(module.name)}</div>`).join('')}</aside><main><span class="muted">Preview mode · ${escapeHtml(subject)}</span><h3>${escapeHtml(previewModule.name)}</h3><p>This is a read-only copy of the screen the selected user will see. Hidden sub-tabs are removed.</p><div id="accessPreviewScreen" class="access-preview-live-screen"></div></main></section>` : '';
    node.innerHTML = `<header><strong>Preview as ${escapeHtml(subject)}</strong><button class="btn light" type="button" data-close-access-preview>Close</button></header><p class="muted">This preview uses your current unsaved checkbox choices. Save is not required to check what will show or hide.</p>${hiddenModules.length ? `<p class="access-preview-will-hide"><strong>Hidden main modules:</strong> ${escapeHtml(hiddenModules.join(', '))}</p>` : ''}${visualNavigation}${content || '<p class="muted">No modules are permitted for this selection.</p>'}`;
    if (previewModule) {
      const source = document.getElementById(previewModule.key);
      const target = $('#accessPreviewScreen');
      if (source && target) {
        const clone = source.cloneNode(true);
        const previewNested = { 'function:scan-regular-part': ['#regularPartTab', '#regularPartEntryTab'], 'function:scan-local-part': ['#localPartTab', '#localPartEntryTab'], 'function:scan-excel-upload': ['#excelStockUploadTab', '#excelStockUploadPanel'], 'function:scan-barcode': ['#barcodeScanStep'], 'function:scan-history': ['.scan-history-table'] };
        Object.entries(previewNested).forEach(([resource, selectors]) => { const allow = effective[resource]?.show === true && effective[resource]?.view === true; if (!allow) selectors.forEach(selector => clone.querySelectorAll(selector).forEach(element => element.remove())); });
        clone.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'));
        clone.querySelectorAll('button,input,select,textarea').forEach(element => { element.disabled = true; });
        clone.classList.add('access-preview-screen-clone', 'active'); target.append(clone);
      }
    }
    node.classList.remove('hidden');
  }
  async function loadAccessControl() {
    if (normalizeUiRole(state.user?.role) !== 'super_admin') return;
    accessControlState.loading = true; accessControlState.error = ''; setAccessControlMessage('Loading registered modules, reports, users and assignments…'); renderAccessPermissions();
    try {
      const [registry, saved, users, assignments] = await Promise.all([api('/api/access-control/registry'), api('/api/access-control/policy'), api('/api/access-control/users'), api('/api/access-control/assignments')]);
      if (!Array.isArray(registry.resources) || !registry.resources.length) throw new Error('The permission registry returned no resources.');
      accessControlState = { ...accessControlState, policy: saved.policy || { roles: {}, users: {} }, resources: registry.resources, actions: registry.actions || [], users: users.users || [], assignments: assignments.assignments || [], loading: false };
      const select = $('#accessUserSelect'); if (select) { const selected = select.value; select.innerHTML = '<option value="">Role default</option>' + accessControlState.users.filter(u => normalizeUiRole(u.role) !== 'super_admin').map(u => `<option value="${escapeHtml(u.id)}">${escapeHtml(u.name || u.username)} (${escapeHtml(roleDisplayName(u.role))})</option>`).join(''); select.value = selected; }
      renderAccessPermissions(); renderAccessAssignments(); renderAccessRoles(); setAccessControlMessage(`${accessControlState.resources.length} modules/functions and ${registry.reports?.length || 0} reports loaded.`, 'success');
    } catch (error) { accessControlState.loading = false; accessControlState.error = error.message || 'Unable to load Access Control data.'; renderAccessPermissions(); setAccessControlMessage(accessControlState.error, 'error'); throw error; }
  }
  async function saveAccessPolicy() { await api('/api/access-control/policy', { method: 'PUT', body: { policy: accessControlState.policy } }); toast('Access policy saved. New requests use the updated permission immediately.', 'success'); }
  async function loadAccessLogs() { const data = await api('/api/access-control/logs'); const node = $('#accessLogRows'); if (node) node.innerHTML = (data.logs || []).map(row => `<tr><td>${escapeHtml(new Date(row.timestamp || row.createdAt || Date.now()).toLocaleString())}</td><td>${escapeHtml(row.performedByUsername || '-')}</td><td>${escapeHtml(roleDisplayName(row.performedByRole))}</td><td>${escapeHtml(row.action || '-')}</td><td>${escapeHtml(row.remarks || '-')}</td><td>${escapeHtml([row.dealerCode, row.auditId].filter(Boolean).join(' / ') || '-')}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No access events recorded yet.</td></tr>'; }
  function bindAccessControlTabLayout() {
    const container = $('.access-control-tabs');
    if (!container || container.dataset.layoutBound === 'true') return;
    container.dataset.layoutBound = 'true';
    const key = `daksh_access_control_tab_layout_${state.user?.id || 'super-admin'}`;
    let saved = {};
    try { saved = JSON.parse(storageGet(key) || '{}') || {}; } catch (_) { saved = {}; }
    const buttons = () => $$('.access-control-tabs [data-access-tab]');
    const save = () => storageSet(key, JSON.stringify({ order: buttons().map(button => button.dataset.accessTab), widths: Object.fromEntries(buttons().map(button => [button.dataset.accessTab, Math.round(button.getBoundingClientRect().width)])) }));
    const byName = Object.fromEntries(buttons().map(button => [button.dataset.accessTab, button]));
    (saved.order || []).forEach(name => { if (byName[name]) container.appendChild(byName[name]); });
    buttons().forEach(button => {
      const width = Number(saved.widths?.[button.dataset.accessTab] || 0);
      if (width >= 128) button.style.width = `${Math.min(360, width)}px`;
      button.draggable = true;
      button.addEventListener('dragstart', event => { button.classList.add('dragging'); event.dataTransfer.effectAllowed = 'move'; });
      button.addEventListener('dragend', () => { button.classList.remove('dragging'); save(); });
      button.addEventListener('dragover', event => { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; });
      button.addEventListener('drop', event => { event.preventDefault(); const source = $('.access-control-tabs .dragging'); if (source && source !== button) container.insertBefore(source, button); save(); });
      const handle = document.createElement('span'); handle.className = 'access-tab-resize-handle'; handle.title = 'Drag to resize'; handle.setAttribute('aria-hidden', 'true'); button.appendChild(handle);
      handle.addEventListener('pointerdown', event => {
        event.preventDefault(); event.stopPropagation();
        const startX = event.clientX; const startWidth = button.getBoundingClientRect().width;
        handle.setPointerCapture?.(event.pointerId);
        const resize = move => { button.style.width = `${Math.max(128, Math.min(360, startWidth + move.clientX - startX))}px`; };
        const finish = () => { document.removeEventListener('pointermove', resize); document.removeEventListener('pointerup', finish); save(); };
        document.addEventListener('pointermove', resize); document.addEventListener('pointerup', finish, { once: true });
      });
    });
  }

  function bindAccessControl() {
    bindAccessControlTabLayout();
    setupAccessPermissionColumnResize();
    $$('.access-control-tabs [data-access-tab]').forEach(button => button.addEventListener('click', () => { $$('.access-control-tabs [data-access-tab]').forEach(item => item.classList.toggle('active', item === button)); $$('[data-access-panel]').forEach(panel => panel.classList.toggle('hidden', panel.dataset.accessPanel !== button.dataset.accessTab)); if (button.dataset.accessTab === 'logs') loadAccessLogs().catch(error => toast(error.message, 'error')); }));
    $('#accessRoleSelect')?.addEventListener('change', () => { if ($('#accessUserSelect')) $('#accessUserSelect').value = ''; renderAccessPermissions(); }); $('#accessUserSelect')?.addEventListener('change', () => { const user = accessControlState.users.find(item => String(item.id) === String($('#accessUserSelect')?.value || '')); if (user && $('#accessRoleSelect')) $('#accessRoleSelect').value = normalizeUiRole(user.role); renderAccessPermissions(); }); $('#accessSearch')?.addEventListener('input', renderAccessPermissions);
    $('#accessControl')?.addEventListener('change', event => { const input = event.target; if (!input.dataset.accessResource) return; const bucket = accessBucket(); const target = accessTarget(); accessControlState.policy[bucket] ||= {}; accessControlState.policy[bucket][target] ||= {}; accessControlState.policy[bucket][target][input.dataset.accessResource] ||= {}; accessControlState.policy[bucket][target][input.dataset.accessResource][input.dataset.accessAction] = input.checked; renderAccessPermissions(); });
    $('#accessControl')?.addEventListener('click', event => { const toggle = event.target.closest('[data-access-toggle]'); if (!toggle) return; const id = toggle.dataset.accessToggle; accessControlState.expanded[id] = toggle.getAttribute('aria-expanded') !== 'true'; renderAccessPermissions(); });
    $('#accessExpandAll')?.addEventListener('click', () => { accessControlState.resources.filter(r => r.kind === 'module' || r.kind === 'tab').forEach(r => { accessControlState.expanded[r.id] = true; }); renderAccessPermissions(); });
    $('#accessCollapseAll')?.addEventListener('click', () => { accessControlState.resources.filter(r => r.kind === 'module' || r.kind === 'tab').forEach(r => { accessControlState.expanded[r.id] = false; }); renderAccessPermissions(); });
    $('#accessPreview')?.addEventListener('click', async event => { event.stopImmediatePropagation(); const userId = $('#accessUserSelect')?.value || ''; const selectedRole = $('#accessRoleSelect')?.value || 'audit_user'; try { const data = await api('/api/access-control/preview', { method: 'POST', body: { role: selectedRole, userId, policy: accessControlState.policy } }); renderAccessPreview(data.effective || {}, selectedRole, userId); } catch (error) { toast(error.message || 'Unable to preview access.', 'error'); } }, true);
    $('#accessPreviewResult')?.addEventListener('click', event => { if (event.target.closest('[data-close-access-preview]')) $('#accessPreviewResult')?.classList.add('hidden'); });
    $('#accessSelectAll')?.addEventListener('click', () => { $$('#accessPermissionRows input').forEach(input => { if (!input.checked) { input.checked = true; input.dispatchEvent(new Event('change', { bubbles: true })); } }); }); $('#accessDeselectAll')?.addEventListener('click', () => { $$('#accessPermissionRows input').forEach(input => { if (input.checked) { input.checked = false; input.dispatchEvent(new Event('change', { bubbles: true })); } }); }); $('#accessReset')?.addEventListener('click', () => { const bucket = accessBucket(); const target = accessTarget(); if (accessControlState.policy[bucket]) delete accessControlState.policy[bucket][target]; renderAccessPermissions(); }); $('#accessPreview')?.addEventListener('click', async () => { const userId = $('#accessUserSelect')?.value || ''; const role = $('#accessRoleSelect')?.value || 'audit_user'; const data = await api(`/api/access-control/preview?role=${encodeURIComponent(role)}&userId=${encodeURIComponent(userId)}`); const allowed = Object.entries(data.effective || {}).filter(([, permissions]) => permissions.view).map(([resource]) => resource.replace(/^(tab|report):/, '')).join(', '); window.alert(`Effective view access: ${allowed || 'No permitted resources'}`); }); $('#accessSavePolicy')?.addEventListener('click', () => saveAccessPolicy().then(() => setAccessControlMessage('Permission changes saved and will be enforced on the next request.', 'success')).catch(error => { setAccessControlMessage(error.message, 'error'); toast(error.message, 'error'); })); $('#accessRefreshAssignments')?.addEventListener('click', () => loadAccessControl().catch(error => toast(error.message, 'error'))); $('#accessRefreshLogs')?.addEventListener('click', () => loadAccessLogs().catch(error => toast(error.message, 'error'))); $('#accessAssignmentRows')?.addEventListener('click', async event => { const id = event.target.dataset.saveAssignment; if (!id) return; const dealer = $(`[data-assignment-dealer="${CSS.escape(id)}"]`)?.value || ''; const audit = $(`[data-assignment-audit="${CSS.escape(id)}"]`)?.value || ''; try { await api(`/api/access-control/assignments/${encodeURIComponent(id)}`, { method: 'PUT', body: { dealerAccess: dealer, auditId: audit } }); setAccessControlMessage('Dealer and audit assignment saved.', 'success'); await loadAccessControl(); } catch (error) { setAccessControlMessage(error.message, 'error'); toast(error.message, 'error'); } });
  }
  function permittedReportTypes() {
    if (!state.effectiveAccessLoaded) return [];
    return [...new Set(Object.keys(REPORT_TITLES).map(type => type === 'wrong-not-found-master' ? 'invalid-scan-report' : type))].filter((type) => {
      const permission = state.effectiveAccess[`report:${type}`];
      return permission?.show === true && permission?.view === true;
    });
  }

  function isReportTypePermitted(type) {
    return state.effectiveAccessLoaded && permittedReportTypes().includes(type);
  }

  function permittedViewIds() {
    if (!state.effectiveAccessLoaded) return [];
    return Object.entries(state.effectiveAccess)
      .filter(([resource, permissions]) => resource.startsWith('tab:') && permissions?.show === true && permissions?.view === true)
      .map(([resource]) => resource.slice(4));
  }

  function isViewPermitted(viewId) {
    return !state.effectiveAccessLoaded || permittedViewIds().includes(viewId);
  }

  function applyReportPermissionVisibility() {
    const select = $('#reportTypeSelect');
    if (!select || !state.effectiveAccessLoaded) return;
    const permitted = new Set(permittedReportTypes());
    Array.from(select.options).forEach((option) => {
      if (!option.value) return;
      const normalizedType = option.value === 'wrong-not-found-master' ? 'invalid-scan-report' : option.value;
      const allowed = permitted.has(normalizedType);
      option.hidden = !allowed;
      option.disabled = !allowed;
    });
    $$('.report-tab').forEach((button) => {
      const reportType = button.dataset.reportType === 'wrong-not-found-master' ? 'invalid-scan-report' : button.dataset.reportType;
      const allowed = permitted.has(reportType);
      button.hidden = !allowed;
      button.disabled = !allowed;
      button.setAttribute('aria-hidden', String(!allowed));
    });
    const fallback = permittedReportTypes()[0] || '';
    if (!permitted.has(select.value)) {
      if (fallback) setReportTab(fallback, { persist: false });
      else {
        select.value = '';
        state.lastReportType = '';
        resetReportPreview('No reports have been permitted for this account.');
      }
    }
  }

  function partMasterActionAllowed(action) {
    const role = normalizeUiRole(state.user?.role);
    if (role === 'super_admin') return true;
    // Older running servers still advertise the former Admin create/edit
    // baseline. Their registry lacks this key, so fail closed until updated.
    if (role === 'admin' && !Object.hasOwn(state.effectiveAccess, 'function:admin-delete-manager')) return false;
    return state.effectiveAccess['function:part-master']?.[action] === true;
  }

  async function applyEffectiveAccess() {
    const data = await api('/api/auth/effective-access'); const effective = data.effective || {};
    state.effectiveAccess = effective;
    state.effectiveAccessLoaded = true;
    // A report is listed as one permission resource; its Show and View grants
    // determine availability for all supported roles (including Admin).
    applyReportPermissionVisibility();
    Object.entries(effective).forEach(([resource, permissions]) => {
      if (!resource.startsWith('tab:')) return;
      const view = resource.slice(4); const link = $(`.side-link[data-view="${CSS.escape(view)}"]`);
      if (link) {
        const auditReportsTab = view === 'reports' && normalizeUiRole(state.user?.role) === 'audit_user';
        link.classList.toggle('hidden', !auditReportsTab && (permissions.show !== true || permissions.view !== true));
      }
    });
    // These selectors correspond to the concrete nested controls in Daksh.html.
    // Backend checks remain authoritative; this only keeps the desktop UI honest.
    const nested = {
      'function:scan-regular-part': ['#regularPartTab', '#regularPartEntryTab'],
      'function:scan-local-part': ['#localPartTab', '#localPartEntryTab'],
      'function:scan-excel-upload': ['#excelStockUploadTab', '#excelStockUploadPanel'],
      'function:scan-save-manual': ['#manualScanForm button[type="submit"]'],
      'function:scan-barcode': ['#barcodeScanStep'],
      'function:scan-history': ['.scan-history-table'],
      'function:bin-transfer-history': ['[data-bin-transfer-tab="binTransferHistoryTab"]', '#binTransferHistoryTab'],
      'function:bin-label-print': ['[data-bin-operation="binLabelPrintTab"]', '#binLabelPrintTab'],
      'function:bin-master-sequence': ['[data-bin-operation="binSequenceTab"]', '#binSequenceTab'],
      'function:part-master-import': ['#uploadMissingCatalogueBtn'],
      'function:part-master-price': ['#updateCataloguePricesBtn'],
    };
    Object.entries(nested).forEach(([resource, selectors]) => {
      const permissions = effective[resource] || {};
      // A screen/tab needs both visibility permissions.  A write-only button
      // (Save Manual Scan) remains available only when Create is allowed.
      const allow = resource === 'function:scan-save-manual' ? permissions.create === true : permissions.show === true && permissions.view === true;
      selectors.forEach(selector => $$(selector).forEach(node => { node.classList.toggle('hidden', !allow); node.classList.toggle('access-control-hidden', !allow); node.hidden = !allow; if ('disabled' in node) node.disabled = !allow; }));
    });
    const superAdmin = normalizeUiRole(state.user?.role) === 'super_admin';
    const allowed = (resource, action = 'view') => superAdmin || (effective[resource]?.[action] === true && (action !== 'view' || effective[resource]?.show === true));
    const visibility = (selector, show) => $$(selector).forEach(node => {
      node.classList.toggle('hidden', !show);
      node.classList.toggle('access-control-hidden', !show);
      node.hidden = !show;
      if ('disabled' in node) node.disabled = !show;
    });
    const reconUploadView = allowed('function:recon-excel-upload');
    const reconReportView = allowed('function:recon-final-summary');
    visibility('#reconciliation .recon-upload-card, #stockUploadHistoryBtn', reconUploadView);
    visibility('#dealerStockUploadForm, #dealerStockTemplateDownloadBtn', allowed('function:recon-excel-upload', 'import'));
    visibility('#reconciliation .recon-summary-card, #reconciliation .recon-report-card, #reconFilters, .recon-tab[data-recon-tab="reconSummaryTab"]', reconReportView);
    visibility('#reconExcel', allowed('function:recon-final-summary', 'export'));
    visibility('#reconPdf', allowed('function:recon-final-summary', 'print'));
    visibility('#reconDeleteStockBtn', superAdmin);
    visibility('#reconReprocessBtn', allowed('function:recon-approve', 'approve'));
    const reconNotice = $('#reconciliationAccessMessage');
    if (reconNotice) reconNotice.classList.toggle('hidden', reconUploadView || reconReportView);
    if (!reconReportView) {
      const summaryPanel = $('#reconSummaryTab');
      if (summaryPanel) { summaryPanel.hidden = true; summaryPanel.classList.remove('active'); }
      state.reconRows = [];
      state.reconLoaded = false;
      renderReconciliationRows();
    } else if ($('.view.active')?.id === 'reconciliation' && !state.reconLoaded && activeReconDealer()) {
      loadReconciliation({ silent: true }).catch(() => {});
    }
    const masterSections = {
      partMasterTab: 'function:part-master',
      dealerAuditTab: 'function:dealer-master',
      userApprovalTab: 'function:user-management',
      adminDeleteMasterTab: 'function:admin-delete-manager',
      scanModificationHistoryTab: 'function:scan-modification-history',
      backupTab: 'function:master-backup',
      toolsTab: 'function:master-tools'
    };
    Object.entries(masterSections).forEach(([panelId, resource]) => {
      const show = allowed(resource) && allowed(resource, 'view');
      const tabButton = $(`.master-tab[data-master-tab="${panelId}"]`);
      if (tabButton) tabButton.dataset.accessAllowed = String(show);
      visibility(`.master-tab[data-master-tab="${panelId}"]`, show);
      const panel = $(`#${panelId}`);
      if (panel && !show) { panel.hidden = true; panel.classList.remove('active'); }
    });
    const visibleMasterTab = $('.master-tab.active:not(.hidden)') || $$('.master-tab').find(node => !node.classList.contains('hidden'));
    if (visibleMasterTab) {
      $$('.master-tab').forEach(node => { const active = node === visibleMasterTab; node.classList.toggle('active', active); node.setAttribute('aria-selected', String(active)); });
      $$('.master-tab-panel').forEach(panel => { const active = panel.id === visibleMasterTab.dataset.masterTab; panel.hidden = !active; panel.classList.toggle('active', active); panel.classList.toggle('hidden', !active); });
    }
    const partCreateAllowed = partMasterActionAllowed('create');
    const partEditAllowed = partMasterActionAllowed('edit');
    ['#addPartTopBtn', '#partEntryCard', '#savePartBtn'].forEach(selector => { const node = $(selector); if (node) node.dataset.accessAllowed = String(partCreateAllowed); });
    const editButton = $('#editPartTopBtn'); if (editButton) editButton.dataset.accessAllowed = String(partEditAllowed);
    visibility('#addPartTopBtn, #partEntryCard, #savePartBtn', partCreateAllowed);
    visibility('#editPartTopBtn', partEditAllowed);
    visibility('#partExportSearchBtn, #downloadCompletePartMasterBtn', allowed('function:part-master-export', 'export'));
    visibility('#refreshPartPricesTopBtn, #auditPriceRefreshCard', allowed('function:part-master-price', 'price'));
    const canManageCatalogue = superAdmin || allowed('function:part-master-import', 'import') || allowed('function:part-master', 'delete');
    visibility('.part-master-more, #downloadCatalogueTemplateBtn', canManageCatalogue);
    visibility('.master-tab[data-master-tab="partMasterUploadHistoryTab"]', canManageCatalogue);
    visibility('#uploadMissingCatalogueBtn', allowed('function:part-master-import', 'import'));
    visibility('#deleteCatalogueBtn, #deleteReuploadCatalogueBtn', partMasterActionAllowed('delete'));
    document.body.classList.toggle('part-master-readonly', !partCreateAllowed && !partEditAllowed && !partMasterActionAllowed('delete'));
    if ($('.view.active')?.id === 'master' && state.masterSearchRows.length) loadParts(state.masterSearch.page || 1).catch(() => {});
    applyReportPermissionVisibility();
    updateReportButtons();
    const activeView = $('.view.active')?.id;
    if (activeView && !isViewPermitted(activeView)) {
      const fallback = permittedViewIds()[0];
      if (fallback) openView(fallback);
    }
  }

  function openView(viewId, title) {
    const requestedLegacyQr = viewId === 'qr';
    if (requestedLegacyQr) viewId = 'binTransfer';
    if (window.DAKSH_NAV?.guardView(viewId, () => openView(viewId, title))) return;
    if (viewId === 'admin') viewId = 'master';
    const role = normalizeUiRole(state.user && state.user.role);
    if (viewId === 'accessControl' && role !== 'super_admin') { toast('Super Admin access is required.', 'error'); viewId = 'dashboard'; }
    if (!isViewPermitted(viewId)) {
      const fallback = permittedViewIds()[0];
      if (!fallback) {
        toast('No application tabs have been permitted for this account.', 'error');
        return;
      }
      if (fallback !== viewId) {
        toast('This tab is not permitted for your account.', 'error');
        viewId = fallback;
      }
    }
    if (viewId === 'reports' && state.user?.permissions?.canViewReports === false) {
      toast('Report access is disabled for this account.', 'error');
      return;
    }
    if (!$(`#${viewId}`)) viewId = 'dashboard';
    window.DAKSH_NAV?.commitView(viewId, next => openView(next));
    localStorage.setItem(ACTIVE_VIEW_KEY, viewId);
    Array.from(document.body.classList)
      .filter((className) => className.startsWith('view-active-'))
      .forEach((className) => document.body.classList.remove(className));
    document.body.classList.add(`view-active-${viewId}`);
    $$('.side-link').forEach((item) => item.classList.toggle('active', item.dataset.view === viewId));
    $$('.view').forEach((view) => view.classList.remove('active'));
    const target = $(`#${viewId}`);
    if (target) target.classList.add('active');
    const viewTitle = viewId === 'master' && ['audit_user', 'mobile_user'].includes(normalizeUiRole(state.user?.role))
      ? 'Part Search'
      : VIEW_TITLES[viewId] || title || 'Dashboard';
    $('#viewTitle').textContent = viewTitle;
    document.title = `DAKSH INVENTORY SYSTEM - ${viewTitle}`;
    updateSystemSubline();
    if (viewId === 'dashboard' && (!state.dashboardLoaded
      || state.dashboardLoadedScopeKey !== dashboardViewScopeKey()
      || Date.now() - state.dashboardLastLoadedAt >= 300000)) {
      loadDashboard().catch((error) => toast(error.message, 'error'));
    } else if (viewId !== 'dashboard') {
      document.body.classList.remove('app-booting');
    }
    if (viewId === 'binTransfer') {
      const dealerCode = binTransferCriteria().dealerCode;
      if (dealerCode) loadBinTransferBins(dealerCode).catch((error) => toast(error.message, 'error'));
      if (requestedLegacyQr) {
        $('[data-bin-transfer-tab="binLabelPrintTab"]')?.click();
      }
    }
    if (viewId === 'scan') {
      // Scan has one operator workspace; legacy controls only support existing adapters.
      $$('#scan .subview').forEach((panel) => panel.classList.toggle('active', panel.id === 'barcodeEntry'));
      state.scanHistoryPage = 1;
      restoreBarcodeScanDefaults();
      renderScanHistoryRecords();
      focusNextBarcodeField();
      const scanJobs = [loadScanHistory(), loadBarcodeBins(), loadPairingQr()];
      if (isAdmin()) scanJobs.push(loadBins());
      Promise.all(scanJobs).catch((error) => toast(error.message, 'error'));
    }
    if (viewId === 'reports') {
      loadCategories().catch((error) => toast(error.message, 'error'));
      setReportProductGroupSummaryVisible(isProductGroupSummaryReport());
      if (isProductGroupSummaryReport()) {
        loadReport({ forceRefresh: false }).catch((error) => toast(error.message, 'error'));
      } else if (activeReportType() === 'local-parts' && (state.localPartsReportStale || !state.reportLoaded || state.lastReportType !== 'local-parts')) {
        loadReport({ forceRefresh: state.localPartsReportStale }).catch((error) => toast(error.message, 'error'));
      }
    }
    if (viewId === 'master') {
      // Opening Master prepares its search controls. Catalogue rows load only
      // after an explicit search, not as a tab side effect.
      if ($('#partMasterResultsCard')) $('#partMasterResultsCard').hidden = true;
      const searchJobs = [loadPartSearchFilters()];
      if (isAdmin() && (normalizeUiRole(state.user?.role) === 'super_admin' || state.effectiveAccess['function:user-management']?.view === true)) searchJobs.push(loadUsers());
      if (normalizeUiRole(state.user?.role) === 'super_admin') searchJobs.push(loadAuthSessionSettings());
      if (normalizeUiRole(state.user?.role) === 'super_admin' || state.effectiveAccess['function:part-master-import']?.import === true) searchJobs.push(loadCatalogueRequiredColumns());
      Promise.all(searchJobs).catch((error) => toast(error.message, 'error'));
    }
    if (viewId === 'devices') {
      Promise.all([loadDevices(), loadPairingQr()]).catch((error) => toast(error.message, 'error'));
    }
    if (viewId === 'archiveRestore') {
      loadAuditBackups().catch((error) => toast(error.message, 'error'));
    }
    if (viewId === 'accessControl') loadAccessControl().catch((error) => toast(error.message, 'error'));
    if (viewId === 'reconciliation' && !state.reconLoaded && activeReconDealer()) {
      loadReconciliation().catch((error) => toast(error.message, 'error'));
    }
  }

  function restoreActiveViewShell() {
    const params = new URLSearchParams(window.location.search);
    const requestedView = params.get('view') || '';
    const savedView = requestedView || localStorage.getItem(ACTIVE_VIEW_KEY) || 'dashboard';
    const normalizedView = savedView === 'admin' ? 'master' : savedView;
    const viewId = $(`#${normalizedView}`) ? normalizedView : 'dashboard';
    openView(viewId, VIEW_TITLES[viewId]);
    let hasPartSearch = false;
    if (viewId === 'reports') {
      restoreReportState();
      const reportType = params.get('reportType');
      if (reportType && REPORT_TITLES[reportType]) setReportTab(reportType, { persist: false });
      if (isProductGroupSummaryReport()) {
        loadReport({ forceRefresh: false }).catch((error) => toast(error.message, 'error'));
      }
    }
    if (viewId === 'master') {
      const form = $('#partSearchForm');
      ['partNumber', 'category', 'group', 'year', 'model', 'mrp'].forEach((key) => {
        const value = params.get(key);
        if (!value || !form) return;
        const field = $(`[name="${CSS.escape(key)}"]`, form);
        if (field) {
          field.value = value;
          hasPartSearch = true;
        }
      });
    }
    return { viewId, hasPartSearch };
  }

  async function finishRestoredViewLoad(restored = {}) {
    if (restored.viewId === 'reports') {
      if (!isProductGroupSummaryReport()) {
        resetReportPreview('Saved report filters loaded. Changes will load automatically.');
      }
    }
    if (restored.viewId === 'master' && restored.hasPartSearch) {
      await loadParts();
    }
  }

  function bindNavigation() {
    $$('.side-link').forEach((button) => {
      button.addEventListener('click', () => {
        openView(button.dataset.view, button.textContent.trim());
      });
    });
    $$('.subtab[data-subview]').forEach((button) => {
      button.addEventListener('click', () => {
        $$('.subtab').forEach((item) => item.classList.remove('active'));
        button.classList.add('active');
        $$('.subview').forEach((view) => view.classList.remove('active'));
        const target = $(`#${button.dataset.subview}`);
        target.classList.add('active');
        state.scanHistoryPage = 1;
        renderScanHistoryRecords();
        loadScanHistory().catch((error) => toast(error.message, 'error'));
        if (button.dataset.subview === 'barcodeEntry') {
          restoreBarcodeScanDefaults();
          loadBarcodeBins().catch((error) => toast(error.message, 'error'));
          focusNextBarcodeField();
        }
        if (button.dataset.subview === 'localPartEntry') {
          syncLocalPartFormIdentity();
          if (!state.localPartHistoryLoaded) loadLocalPartHistory({ page: 1 }).catch((error) => toast(error.message, 'error'));
        }
      });
    });
    $$('.master-tab').forEach((button) => {
      button.addEventListener('click', () => {
        const target = button.dataset.masterTab;
        if (button.hidden || button.classList.contains('hidden') || button.classList.contains('access-control-hidden')) return;
        if (button.classList.contains('admin-only') && !isAdmin()) {
          toast('Administrator access is required to open this section.', 'error');
          return;
        }
        $$('.master-tab').forEach((item) => {
          const active = item === button;
          item.classList.toggle('active', active);
          item.setAttribute('aria-selected', String(active));
        });
        $$('.master-tab-panel').forEach((panel) => {
          const active = panel.id === target;
          panel.classList.toggle('active', active);
          // Keep the CSS hidden class in sync with the HTML hidden property.
          // applyEffectiveAccess adds both; updating only the property leaves
          // inactive panels permanently display:none after a tab is clicked.
          panel.classList.toggle('hidden', !active);
          panel.hidden = !active;
        });
        if (target === 'scanModificationHistoryTab') loadScanModificationHistory().catch((error) => toast(error.message, 'error'));
        if (target === 'partMasterTab' && (normalizeUiRole(state.user?.role) === 'super_admin' || state.effectiveAccess['function:part-master-price']?.price === true)) loadAuditPriceRefreshScope().catch((error) => toast(error.message, 'error'));
      });
    });
    $$('.bin-transfer-tab').forEach((button) => {
      button.addEventListener('click', () => {
        const target = button.dataset.binTransferTab;
        $$('.bin-transfer-tab').forEach((item) => {
          const active = item === button;
          item.classList.toggle('active', active);
          item.setAttribute('aria-selected', String(active));
        });
        $$('.bin-transfer-panel').forEach((panel) => {
          const active = panel.id === target;
          panel.classList.toggle('active', active);
          panel.hidden = !active;
        });
        if (target === 'binTransferHistoryTab') {
          loadBinTransferHistory().catch((error) => toast(error.message, 'error'));
        } else {
          setBinWorkspaceMode(state.binWorkspaceMode || 'binTransferMainTab');
          renderBinTransferParts(state.binTransferParts, state.binTransferParts.length ? '' : 'Click Show Parts to load available scanned parts.');
        }
      });
    });
    $$('.bin-operation-tab').forEach(button => {
      button.addEventListener('click', () => {
        state.binWorkspaceMode = button.dataset.binOperation;
        setBinWorkspaceMode(state.binWorkspaceMode);
      });
    });
  }

  function bindEvents() {
    if (state.eventsBound) return;
    state.eventsBound = true;
    $('#logoutBtn')?.addEventListener('click', () => window.DAKSH_NAV ? window.DAKSH_NAV.confirmLeave(logout) : logout());
    $('#headerSettingsBtn')?.addEventListener('click', () => {
      if (!isAdmin()) {
        toast('Settings are available to administrators.', 'error');
        return;
      }
      const settingsTab = $('.master-tab[data-master-tab="toolsTab"]');
      if (!settingsTab || settingsTab.hidden || settingsTab.classList.contains('hidden')) {
        toast('Settings access is not enabled for this account.', 'error');
        return;
      }
      openView('master');
      settingsTab.click();
    });
    $('#recoverySecurityBtn')?.addEventListener('click', async () => {
      const dialog = $('#recoverySecurityDialog');
      const select = $('#recoverySecurityQuestion');
      const status = $('#recoverySecurityStatus');
      try {
        const [questionData, currentData] = await Promise.all([
          api('/api/auth/recovery/questions'),
          api('/api/auth/recovery/security-question')
        ]);
        select.replaceChildren(...(questionData.questions || []).map(item => {
          const option = document.createElement('option'); option.value = item.key; option.textContent = item.label; return option;
        }));
        if (currentData.questionKey) select.value = currentData.questionKey;
        status.textContent = currentData.configured ? 'This question and answer are shared by all active user accounts. Saving replaces the shared setting.' : 'No shared recovery question is configured yet.';
        $('#recoverySecurityForm').elements.answer.value = '';
        dialog.showModal();
      } catch (error) { toast(error.message, 'error'); }
    });
    $('#recoverySecurityCancel')?.addEventListener('click', () => $('#recoverySecurityDialog')?.close());
    $('#recoverySecurityForm')?.addEventListener('submit', async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const values = Object.fromEntries(new FormData(form).entries());
      try {
        const data = await api('/api/auth/recovery/security-question', { method: 'PUT', body: values });
        $('#recoverySecurityDialog')?.close();
        toast(data.message || 'Recovery security question saved.', 'success');
      } catch (error) { $('#recoverySecurityStatus').textContent = error.message; }
    });
    window.DAKSH_NAV?.registerSave('barcodeScanForm', async form => {
      if (String(form.elements.rawScan?.value || '').trim()) {
        clearTimeout(form.elements.rawScan.autoSaveTimer);
        await submitScan(form, { confirmBeforeSave: false });
      } else await saveBarcodeManualScan();
    });
    window.DAKSH_NAV?.registerSave('manualScanForm', form => submitScan(form, { confirmBeforeSave: false }));
    window.DAKSH_NAV?.registerSave('localPartForm', form => saveLocalPart(form));
    window.DAKSH_NAV?.registerPending?.($('#barcodeScanForm'), () => state.barcodeAutoSaving || state.barcodeCaptureQueue.length > 0);
    window.DAKSH_NAV?.registerSave('binTransferForm', () => submitUnifiedBinTransfer());
    window.DAKSH_NAV?.registerSave('binTransferPartsRows', () => submitUnifiedBinTransfer());
    $('#clearCacheReloadBtn')?.addEventListener('click', () => clearDashboardCacheAndReload().catch((error) => toast(error.message, 'error')));
    $('#userMenuButton')?.addEventListener('click', (event) => {
      event.stopPropagation();
      setUserMenuOpen($('#userDropdown')?.hidden !== false);
    });
    document.addEventListener('click', (event) => {
      const copyButton = event.target.closest('.copy-part-btn');
      if (copyButton) {
        event.preventDefault();
        event.stopPropagation();
        const part = String(copyButton.dataset.part || '').trim();
        if (!part) {
          toast('Part number is not available', 'error');
          return;
        }
        copyTextValue(part, copyButton.dataset.copyLabel || 'Part number').catch((error) => toast(error.message, 'error'));
        return;
      }
      const removeButton = event.target.closest('.remove-part-btn');
      if (removeButton) {
        event.preventDefault();
        event.stopPropagation();
        if (removeButton.disabled) return;
        const part = String(removeButton.dataset.part || removeButton.dataset.partNumber || '').trim();
        const mode = String(removeButton.dataset.deleteMode || '').trim().toLowerCase();
        const scanId = String(removeButton.dataset.scanId || '').trim();
        if (mode === 'scan' && scanId) {
          deleteSingleScan(scanId).catch((error) => toast(error.message, 'error'));
          return;
        }
        deletePartScansByNumber(part, {
          dealerCode: removeButton.dataset.dealerCode || currentDealerCode(),
          auditId: removeButton.dataset.auditId || ''
        }).catch((error) => toast(error.message, 'error'));
        return;
      }
      if (!event.target.closest('#userMenu')) setUserMenuOpen(false);
    }, true);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if ($('#deleteModal') && !$('#deleteModal')?.classList.contains('hidden')) {
          closeDeleteModal(false);
          return;
        }
        setUserMenuOpen(false);
        closeScanEditModal();
      }
    });
    $('#scanEditForm')?.addEventListener('submit', (event) => saveEditedScan(event).catch((error) => {
      const message = $('#scanEditMessage');
      if (message) {
        message.className = 'form-message error';
        message.textContent = error.message || 'Part update failed';
      }
    }));
    $('#scanEditReasonList')?.addEventListener('change', (event) => {
      const selected = event.target.closest('input[data-scan-edit-reason]');
      if (!selected) return;
      const reason = selected.checked ? selected.value : '';
      setScanEditReason($('#scanEditForm'), reason);
      if (selected.checked) selected.focus();
    });
    $('#scanEditClose')?.addEventListener('click', closeScanEditModal);
    $('#scanEditCancel')?.addEventListener('click', closeScanEditModal);
    $('#scanEditModal')?.addEventListener('click', (event) => {
      if (event.target.id === 'scanEditModal') closeScanEditModal();
    });
    $('#copyServerUrlBtn').addEventListener('click', () => copyServerUrl().catch((error) => toast(error.message, 'error')));
    $('#copyHealthUrlBtn')?.addEventListener('click', () => copyHealthUrl().catch((error) => toast(error.message, 'error')));
    $('#copyMobileScannerUrlBtn')?.addEventListener('click', () => copyMobileScannerUrl().catch((error) => toast(error.message, 'error')));
    $('#copyServerAddressBtn')?.addEventListener('click', () => copyServerUrl().catch((error) => toast(error.message, 'error')));
    $('#testConnectionBtn')?.addEventListener('click', () => testConnection().catch((error) => toast(error.message, 'error')));
    $('#refreshPairingQrBtn')?.addEventListener('click', () => loadPairingQr().then(() => toast('QR refreshed')).catch((error) => toast(error.message, 'error')));
    $('#openPairingQrBtn')?.addEventListener('click', () => loadPairingQr().then(() => toast('Pairing QR ready')).catch((error) => toast(error.message, 'error')));
    $('#openPairingQrBtn')?.addEventListener('click', () => $('#devicePairingPanel')?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
    $('#autoDetectScannersBtn')?.addEventListener('click', () => autoDetectScanners().catch((error) => toast(error.message, 'error')));
    $('#manualIpConnectBtn')?.addEventListener('click', () => manualIpConnect().catch((error) => toast(error.message, 'error')));
    $('#networkTestBtn')?.addEventListener('click', () => runNetworkTest().catch((error) => toast(error.message, 'error')));
    $('#runDeviceDiagnosticsBtn')?.addEventListener('click', async () => {
      const button = $('#runDeviceDiagnosticsBtn');
      button.disabled = true;
      try { await Promise.all([testConnection(), runNetworkTest(), loadDevices()]); toast('Diagnostics completed'); }
      catch (error) { toast(error.message || 'Diagnostics could not complete', 'error'); }
      finally { button.disabled = false; }
    });
    $('#deviceWorkspaceSearch')?.addEventListener('input', () => loadDevices().catch(() => undefined));
    $$('.device-filter').forEach((button) => button.addEventListener('click', () => {
      state.deviceControlFilter = button.dataset.deviceFilter || 'all';
      $$('.device-filter').forEach((item) => item.classList.toggle('active', item === button));
      loadDevices().catch((error) => toast(error.message, 'error'));
    }));
    bindDeviceControlTabs();
    $('#productGroupSearch')?.addEventListener('input', () => renderProductGroupSummary());
    $('#productGroupExportBtn')?.addEventListener('click', () => exportProductGroupSummary().catch((error) => toast(error.message, 'error')));
    $('#productGroupSummaryRows')?.addEventListener('click', (event) => {
      const button = event.target.closest('.product-group-detail-link');
      if (!button) return;
      loadProductGroupDetails(button.dataset.productGroup, button.dataset.partSubGroup).catch((error) => toast(error.message, 'error'));
    });
    $('#productGroupDetailExportBtn')?.addEventListener('click', () => exportProductGroupDetails().catch((error) => toast(error.message, 'error')));
    $('#clearConnectionLogsBtn')?.addEventListener('click', () => clearConnectionLogs().catch((error) => toast(error.message, 'error')));
    $('#clearOfflineDevicesBtn')?.addEventListener('click', async () => {
      if (!window.confirm('Clear all offline device registrations for this dealer? Inventory and audit history will remain.')) return;
      try {
        const result = await api('/api/devices/clear-offline', { method: 'POST', body: { dealerCode: state.activeDealerId } });
        toast(result.message || 'Offline devices cleared');
        await loadDevices();
      } catch (error) { toast(error.message, 'error'); }
    });
    $('#syncCopyServerUrlBtn').addEventListener('click', () => copyServerUrl().catch((error) => toast(error.message, 'error')));
    $('#syncCopyMobileScannerUrlBtn')?.addEventListener('click', () => copyMobileScannerUrl().catch((error) => toast(error.message, 'error')));
    $('#streamViewAll')?.addEventListener('click', () => openView('scan'));
    $('#topBinsViewAll')?.addEventListener('click', () => openView('reports'));
    $('#loadLabelBinsBtn')?.addEventListener('click', () => loadLabelBins().catch((error) => toast(error.message, 'error')));
    $('#labelDealerSelect')?.addEventListener('change', () => loadLabelBins().catch((error) => toast(error.message, 'error')));
    $('#barcodeBinLocation')?.addEventListener('input', (event) => {
      event.target.value = cleanDealerCode(event.target.value);
      localStorage.setItem(BARCODE_LAST_BIN_KEY, event.target.value);
      state.barcodeServerDuplicateChecks.clear();
      state.barcodeScanLocks.clear();
      state.barcodeDuplicateLocks.clear();
      setLivePill('barcodeReadyStatus', event.target.value ? 'Confirming bin...' : 'Enter Bin Location', false);
      updateScanTypeFields(event.target.closest('form'));
      state.validatedBarcodeBin = '';
      state.barcodeBinValidationError = '';
      state.barcodeBinValidationPending = false;
      state.barcodeBinValidationPendingKey = '';
      // Automatically validate completed bin input.
clearTimeout(state.barcodeAutoBinTimer);
const binField = event.target;
const binForm = binField.closest('form');
const expectedBin = binField.value;
const expectedDealer = binForm?.elements.dealerCode.value;

updateBarcodeWorkspace(binForm);

if (expectedBin && expectedDealer &&
    binForm?.elements.type.value === 'INWARD') {
    state.barcodeAutoBinTimer = setTimeout(() => {
        if (binField.value !== expectedBin ||
            binForm.elements.dealerCode.value !== expectedDealer ||
            binForm.elements.type.value !== 'INWARD') return;

        validateBarcodeSourceBin(binForm)
            .catch(console.warn);
    }, 500);
}
    });
    $('#barcodePartNumber')?.addEventListener('input', () => {
      const form = $('#barcodeScanForm');
      const partNumber = normalizePartText(form.elements.part.value || '');
      updateBarcodeManualPartWidth(form);
      if (form.dataset.moqPart !== partNumber) {
        clearBarcodeManualPartMaster(form);
        form.dataset.manualQuantityPart = '';
        form.elements.qty.value = '1';
      }
      scheduleBarcodeManualMoqLookup();
      clearTimeout(state.barcodeManualBinLookupTimer);
      // A selected INWARD bin is the destination for the part being entered.
      // Only a deduction needs a new source-bin decision per part.
      if (['OUTWARD', 'FITTED', 'DAMAGE'].includes(String(form.elements.type.value || '').toUpperCase())) {
        form.dataset.manualOutwardBin = '';
        form.elements.binLocation.value = '';
        state.barcodeManualBinPromptScope = '';
      }
      state.barcodeManualBinLookupTimer = setTimeout(() => {
        loadBarcodeManualOutwardBins(form).catch((error) => {
          $('#barcodePartLocationStatus').textContent = `Could not load source bins: ${error.message}`;
        });
      }, 250);
    });
    $('#barcodePartNumber')?.addEventListener('change', () => {
      scheduleBarcodeManualMoqLookup();
      loadBarcodeManualOutwardBins($('#barcodeScanForm')).catch(console.warn);
    });
    $('#barcodeScanForm [name="qty"]')?.addEventListener('input', () => {
      const form = $('#barcodeScanForm');
      const partNumber = normalizePartText(form.elements.part.value || '');
      if (validPartText(partNumber)) form.dataset.manualQuantityPart = partNumber;
      form.dataset.manualOutwardBin = '';
      form.elements.binLocation.value = '';
      state.barcodeManualBinPromptScope = '';
    });
    $('#barcodePartNumber')?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      saveBarcodeManualScan().catch((error) => toast(error.message, 'error'));
    });
    $('#barcodeBinLocation')?.addEventListener('keydown', (event) => {
      if (!['Enter', 'Tab'].includes(event.key)) return;
      event.preventDefault();
      acceptBarcodeBinQr(event.target.value, event.target);
      updateScanTypeFields(event.target.closest('form'));
      validateBarcodeSourceBin().then(() => { if (state.validatedBarcodeBin) focusNextBarcodeField(); }).catch(console.warn);
    });
    $('#barcodeBinLocation')?.addEventListener('change', (event) => {
      acceptBarcodeBinQr(event.target.value, event.target);
      updateScanTypeFields(event.target.closest('form'));
      validateBarcodeSourceBin().catch(console.warn);
    });
    $('#barcodeBeep')?.addEventListener('change', (event) => setText('barcodeBeepLabel', event.target.checked ? 'Beep: ON' : 'Beep: OFF'));
    $('#saveBarcodeManualScan')?.addEventListener('click', () => saveBarcodeManualScan().catch((error) => toast(error.message, 'error')));
    $('#clearBarcodeManualEntry')?.addEventListener('click', () => {
      const form = $('#barcodeScanForm');
      form.elements.part.value = '';
      updateBarcodeManualPartWidth(form);
      form.elements.qty.value = '1';
      form.elements.moq.value = '';
      form.dataset.moqPart = '';
      form.dataset.manualQuantityPart = '';
      ++state.barcodeManualMoqLookupRequestId;
      form.elements.regdNo.value = '';
      form.elements.jobCardNo.value = '';
      form.elements.binLocation.value = '';
      form.dataset.manualOutwardBin = '';
      state.barcodeManualBinPromptScope = '';
      ['partName', 'category', 'mrp', 'dlc'].forEach((name) => { form.elements[name].value = ''; });
      $$('.suggest-menu', $('#regularPartEntryTab')).forEach((menu) => { menu.innerHTML = ''; menu.style.display = 'none'; });
      $('#barcodePartLocationStatus').textContent = '';
    });
    $('#clearBarcodeScan')?.addEventListener('click', () => {
      clearTimeout($('#barcodeRaw').autoSaveTimer);
      resetBarcodeScanFields($('#barcodeScanForm'));
      setLivePill('barcodeReadyStatus', $('#barcodeBinLocation').value ? 'Ready for Scan' : 'Enter Bin Location', Boolean($('#barcodeBinLocation').value));
      focusNextBarcodeField();
    });
    $('#manualScanForm [name="bin"]')?.addEventListener('input', (event) => {
      event.target.value = cleanDealerCode(event.target.value);
      updateScanTypeFields(event.target.closest('form'));
      clearTimeout(state.manualBinValidationTimer);
      if (!event.target.value) state.validatedManualBin = '';
      else state.manualBinValidationTimer = setTimeout(() => validateManualSourceBin().catch(console.warn), 250);
    });
    $('#manualScanForm [name="bin"]')?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      const form = event.target.closest('form');
      updateScanTypeFields(form);
      validateManualSourceBin(form).then(() => { if (!$('[name="part"]', form).disabled) $('[name="part"]', form).focus(); }).catch(console.warn);
    });
    $('#manualScanForm [name="part"]')?.addEventListener('input', (event) => {
      const form = event.target.closest('form');
      clearTimeout(state.manualSourceBinLookupTimer);
      state.manualSourceBinLookupTimer = setTimeout(() => {
        lookupManualSourceBins(form).catch((error) => {
          const hint = $('#manualBinHint');
          if (hint) hint.textContent = `Could not load source bins: ${error.message}`;
        });
      }, 280);
    });
    $('#manualScanForm [name="part"]')?.addEventListener('change', (event) => {
      lookupManualSourceBins(event.target.closest('form')).catch(console.warn);
    });
    $('#clearManualScan')?.addEventListener('click', () => {
      const form = $('#manualScanForm');
      localStorage.removeItem(manualBinStorageKey(form));
      resetManualScanFields(form, { keepBin: false });
    });
    $('#clearBarcodeBin')?.addEventListener('click', () => {
      $('#barcodeBinLocation').value = '';
      localStorage.removeItem(BARCODE_LAST_BIN_KEY);
      state.barcodeServerDuplicateChecks.clear();
      state.barcodeScanLocks.clear();
      state.barcodeDuplicateLocks.clear();
      setLivePill('barcodeReadyStatus', 'Enter Bin Location', false);
      $('#barcodeBinLocation').focus();
      updateScanTypeFields($('#barcodeBinLocation').closest('form'));
    });
    $('#binManagementDealer')?.addEventListener('change', () => {
      state.binMasterSelectedBins.clear();
      state.binMasterPage = 1;
      $('#binMasterRows').innerHTML = '<tr><td colspan="8" class="muted">Loading BIN locations...</td></tr>';
      loadBins().catch((error) => toast(error.message, 'error'));
    });
    $('#binManagementSearch')?.addEventListener('input', () => {
      clearTimeout($('#binManagementSearch').searchTimer);
      $('#binManagementSearch').searchTimer = setTimeout(() => { state.binMasterPage = 1; loadBins().catch((error) => toast(error.message, 'error')); }, 250);
    });
    $('#binManagementCategory')?.addEventListener('change', () => { state.binMasterPage = 1; loadBins().catch(error => toast(error.message, 'error')); });
    $('#binManagementFilterStatus')?.addEventListener('change', () => { state.binMasterPage = 1; loadBins().catch(error => toast(error.message, 'error')); });
    $('#binMasterPageSize')?.addEventListener('change', () => { state.binMasterPage = 1; loadBins().catch(error => toast(error.message, 'error')); });
    $('#binMasterPrevPageBtn')?.addEventListener('click', () => loadBins({ page: state.binMasterPage - 1 }).catch(error => toast(error.message, 'error')));
    $('#binMasterNextPageBtn')?.addEventListener('click', () => loadBins({ page: state.binMasterPage + 1 }).catch(error => toast(error.message, 'error')));
    $('#refreshBinManagementBtn')?.addEventListener('click', () => loadBins().catch((error) => toast(error.message, 'error')));
    $('#openBinCreateDialogBtn')?.addEventListener('click', openBinCreateDialog);
    $('#closeBinCreateDialogBtn')?.addEventListener('click', () => $('#binCreateDialog')?.close?.());
    $('#binCreateDialog')?.addEventListener('click', event => { if (event.target === $('#binCreateDialog')) $('#binCreateDialog').close?.(); });
    $('#showSingleBinCreateBtn')?.addEventListener('click', () => showBinCreateMode('single'));
    $('#showSequenceBinCreateBtn')?.addEventListener('click', () => showBinCreateMode('sequence'));
    $('#exportBinMasterBtn')?.addEventListener('click', () => exportBinMaster().catch((error) => toast(error.message, 'error')));
    $('#deleteSelectedBinsBtn')?.addEventListener('click', () => deleteSelectedBins().catch((error) => toast(error.message, 'error')));
    $('#deleteAllDealerBinsBtn')?.addEventListener('click', () => deleteAllDealerBins().catch((error) => toast(error.message, 'error')));
    $('#printSelectedBinsBtn')?.addEventListener('click', () => {
      const codes = Array.from(state.binMasterSelectedBins.values());
      if (!codes.length) { toast('Select at least one bin to print labels.', 'error'); return; }
      selectBinsForLabels(codes).catch(error => toast(error.message, 'error'));
    });
    $('#selectAllBins')?.addEventListener('change', (event) => {
      $$('.bin-management-check').forEach((box) => {
        box.checked = event.target.checked;
        if (event.target.checked) state.binMasterSelectedBins.set(String(box.value), String(box.dataset.bin || ''));
        else state.binMasterSelectedBins.delete(String(box.value));
      });
    });
    $('#binMasterRows')?.addEventListener('change', event => {
      const box = event.target.closest('.bin-management-check');
      if (!box) return;
      if (box.checked) state.binMasterSelectedBins.set(String(box.value), String(box.dataset.bin || ''));
      else state.binMasterSelectedBins.delete(String(box.value));
      const boxes = $$('.bin-management-check');
      if ($('#selectAllBins')) $('#selectAllBins').checked = boxes.length > 0 && boxes.every(item => item.checked);
    });
    $('#binMasterRows')?.addEventListener('click', (event) => {
      const printButton = event.target.closest('.print-bin-label-btn');
      if (printButton) {
        selectBinsForLabels([printButton.dataset.bin]).catch(error => toast(error.message, 'error'));
        return;
      }
      const editButton = event.target.closest('.edit-bin-btn');
      if (editButton) {
        editBin(editButton.dataset.id).catch((error) => toast(error.message, 'error'));
        return;
      }
      const toggleButton = event.target.closest('.toggle-bin-active-btn');
      if (toggleButton) {
        const bin = findBinRow(toggleButton.dataset.id);
        setBinActive(toggleButton.dataset.id, !(bin?.active !== false)).catch((error) => toast(error.message, 'error'));
        return;
      }
      const deleteButton = event.target.closest('.delete-bin-btn');
      if (deleteButton) deleteSingleBin(deleteButton.dataset.id).catch((error) => toast(error.message, 'error'));
    });
    $('#previewLabelsBtn')?.addEventListener('click', () => previewLabels().catch((error) => toast(error.message, 'error')));
    $('#printLabelsBtn')?.addEventListener('click', () => printLabels().catch((error) => toast(error.message, 'error')));
    $('#downloadLabelPdfBtn')?.addEventListener('click', () => downloadLabels('pdf').catch((error) => toast(error.message, 'error')));
    $('#downloadLabelExcelBtn')?.addEventListener('click', () => downloadLabels('excel').catch((error) => toast(error.message, 'error')));
    $('#downloadLabelPngZipBtn')?.addEventListener('click', () => downloadLabels('zip').catch((error) => toast(error.message, 'error')));
    $('#openBinLabelPrintBtn')?.addEventListener('click', () => {
      const workspace = $('[data-bin-transfer-tab="binWorkspaceTab"]');
      if (workspace && !workspace.classList.contains('active')) workspace.click();
      state.binWorkspaceMode = 'binLabelPrintTab';
      setBinWorkspaceMode('binLabelPrintTab');
    });
    const saveLabelEdit = queueBinLabelPreferences;
    $('#binLabelForm')?.addEventListener('input', event => { if (event.target.id !== 'binLabelDealer') saveLabelEdit(); });
    $('#binLabelForm')?.addEventListener('change', event => { if (event.target.id !== 'binLabelDealer') saveLabelEdit(); });
    ['binLabelPartsRows','binLabelSelectAllParts','binLabelPartSearch'].forEach(id => $('#'+id)?.addEventListener(id === 'binLabelPartSearch' ? 'input' : 'change', () => setTimeout(saveLabelEdit, 0)));
    ['binLabelSelectAllPartsBtn','binLabelClearPartsBtn'].forEach(id => $('#'+id)?.addEventListener('click', () => setTimeout(saveLabelEdit, 0)));
    $('#binLabelLoadBinsBtn')?.addEventListener('click', () => loadBinLabelBins().catch((error) => toast(error.message, 'error')));
    $('#binLabelBinsButton')?.addEventListener('click', (event) => {
      event.stopPropagation();
      const panel = $('#binLabelBinsPanel');
      if (panel) panel.hidden = !panel.hidden;
      $('#binLabelBinsControl')?.classList.toggle('open', panel?.hidden === false);
    });
    $('#binLabelBinsPanel')?.addEventListener('click', (event) => event.stopPropagation());
    $('#binLabelBinsPanel')?.addEventListener('change', (event) => {
      if (event.target.id === 'binLabelSelectAllBins') {
        $$('.bin-label-bin-option').forEach((box) => {
          box.checked = event.target.checked;
        });
      }
      syncBinLabelBinsSelectAllState();
      updateBinLabelBinsButton();
      clearBinLabelSelection('Click Print Selected Labels for bin-only labels, or Show Parts to choose part labels.');
      updateBinLabelBinsButton();
    });
    document.addEventListener('click', () => {
      const panel = $('#binLabelBinsPanel');
      if (panel) panel.hidden = true;
      $('#binLabelBinsControl')?.classList.remove('open');
    });
    $('#binLabelLoadPartsBtn')?.addEventListener('click', () => loadBinLabelParts().catch((error) => toast(error.message, 'error')));
    $('#binLabelPartSearch')?.addEventListener('input', () => renderBinLabelParts(state.binLabelParts || []));
    $('#binLabelPartsRows')?.addEventListener('change', (event) => {
      const box = event.target.closest('.bin-label-part-check');
      if (!box) return;
      if (box.checked) state.binLabelSelectedKeys.add(box.dataset.key);
      else state.binLabelSelectedKeys.delete(box.dataset.key);
      state.binLabelPreviewItems = [];
      syncBinLabelSelectAllState();
      setText('binLabelPreviewCount', '0 labels');
    });
    $('#binLabelSelectAllParts')?.addEventListener('change', (event) => {
      $$('.bin-label-part-check').forEach((box) => {
        box.checked = event.target.checked;
        if (event.target.checked) state.binLabelSelectedKeys.add(box.dataset.key);
        else state.binLabelSelectedKeys.delete(box.dataset.key);
      });
      state.binLabelPreviewItems = [];
      syncBinLabelSelectAllState();
    });
    $('#binLabelSelectAllPartsBtn')?.addEventListener('click', () => {
      $$('.bin-label-part-check').forEach((box) => {
        box.checked = true;
        state.binLabelSelectedKeys.add(box.dataset.key);
      });
      state.binLabelPreviewItems = [];
      syncBinLabelSelectAllState();
    });
    $('#binLabelClearPartsBtn')?.addEventListener('click', () => {
      state.binLabelSelectedKeys = new Set();
      $$('.bin-label-part-check').forEach((box) => { box.checked = false; });
      state.binLabelPreviewItems = [];
      syncBinLabelSelectAllState();
      setText('binLabelPreviewCount', '0 labels');
    });
    ['binLabelWidth', 'binLabelHeight', 'binLabelQrSize', 'binLabelPartFont', 'binLabelBinFont', 'binLabelBold', 'binLabelPrintAreaMode', 'binLabelCopies'].forEach((id) => {
      $(`#${id}`)?.addEventListener('change', () => {
        if (!state.binLabelPreviewItems.length) return;
        previewBinLabels().catch((error) => toast(error.message, 'error'));
      });
    });
    $('#binLabelPreviewBtn')?.addEventListener('click', () => previewBinLabels().catch((error) => toast(error.message, 'error')));
    $('#binLabelPrintBtn')?.addEventListener('click', () => printBinLabels().catch((error) => toast(error.message, 'error')));
    $('#binLabelLogExportBtn')?.addEventListener('click', () => exportBinLabelLog().catch((error) => toast(error.message, 'error')));
    $('#manualScanForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      if (form.dataset.submitting === 'true') return;
      setScanFormSubmitting(form, true);
      try {
        await submitScan(form, { confirmBeforeSave: false });
      } catch (error) {
        playScanTone('error');
        toast(error.message || 'Manual scan could not be saved', 'error');
      } finally {
        setScanFormSubmitting(form, false);
      }
    });
    $('#localPartForm')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      if (form.dataset.submitting === 'true') return;
      try {
        await saveLocalPart(form);
      } catch (error) {
        const message = $('#localPartFormMessage');
        if (message) {
          message.className = 'form-message error';
          message.textContent = error.message || 'Local Part could not be saved';
        }
        toast(error.message || 'Local Part could not be saved', 'error');
      }
    });
    $('#localPartSaveBtn')?.addEventListener('click', () => {
      const form = $('#localPartForm');
      if (!form || form.dataset.submitting === 'true') return;
      if (typeof form.requestSubmit === 'function') {
        form.requestSubmit();
      } else {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      }
    });
    let excelStockBatch = null;
    let excelSelectedFile = null;
    let excelUploadInProgress = false;
    let excelStockPage = 1;
    let excelEditingRow = -1;
    const excelStockApi = '/api/excel-stock-upload';
    const downloadExcelStockFile = async (path, fileName) => {
      const headers = {}; if (state.token) headers.Authorization = `Bearer ${state.token}`;
      const response = await fetch(apiUrl(path), { headers, credentials: 'include' });
      if (!response.ok) { let detail = 'Excel download failed.'; try { detail = (await response.json()).message || detail; } catch (_) {} throw new Error(detail); }
      const url = URL.createObjectURL(await response.blob()); const link = document.createElement('a');
      link.href = url; link.download = fileName; document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
    };
    const excelSelectedDealer = () => {
      const role = normalizeUiRole(state.user?.role);
      const assigned = state.assignedDealers || [];
      const assignedDealer = assigned.length === 1
        ? cleanDealerCode(assigned[0].dealerCode || assigned[0].code || assigned[0].id || '')
        : '';
      const dashboardDealer = cleanDealerCode($('#dashboardDealerSelect')?.value || state.dashboardDealerCode || '');
      const firstDealer = cleanDealerCode((state.dealers || []).find(dealer => dealer.active !== false && !isTestDealer(dealer))?.dealerCode || '');
      if (role === 'audit_user') return cleanDealerCode(activeDealerId() || assignedDealer || selectedScanDealerCode());
      if (role === 'super_admin') return cleanDealerCode(dashboardDealer || activeDealerId() || firstDealer || selectedScanDealerCode());
      return cleanDealerCode(selectedScanDealerCode() || activeDealerId() || currentDealerCode());
    };
    const excelStockNotice = (message, error = false) => {
      const node = $('#excelStockMessage'); if (!node) return;
      node.textContent = message; node.className = error ? 'form-message error' : 'form-message';
      node.hidden = !message;
    };
    const excelHtml = (value) => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
    // Keep physical scan-stock upload in Scan; Reconciliation has its DMS review below.
    const openExcelUploadTab = () => {
      const panel = $('#excelStockUploadPanel'); const dealerCode = excelSelectedDealer();
      if (!panel) return;
      $('#regularPartEntryTab').hidden = true; $('#localPartEntryTab').hidden = true; panel.hidden = false;
      $('#regularPartTab').classList.remove('active'); $('#regularPartTab').setAttribute('aria-selected', 'false');
      $('#localPartTab').classList.remove('active'); $('#localPartTab').setAttribute('aria-selected', 'false');
      $('#excelStockUploadTab').classList.add('active'); $('#excelStockUploadTab').setAttribute('aria-selected', 'true');
      const dealer = dealerByCode(dealerCode) || {};
      $('#excelStockDealer').textContent = dealerCode ? `${dealerCode}${dealer.dealerName ? ` · ${dealer.dealerName}` : ''}` : 'Select a dealer to start';
      $('#excelStockFile').disabled = !dealerCode;
      $('#excelUploadFileBtn').disabled = !dealerCode || !excelSelectedFile || excelUploadInProgress;
      if (!dealerCode) excelStockNotice('Select a dealer before choosing a stock file.', true);
      else loadExcelUploadHistory().catch(error => excelStockNotice(error.message, true));
    };
    const excelStockVisibleRows = () => {
      if (!excelStockBatch) return [];
      const query = clean($('#excelStockSearch')?.value).toUpperCase(); const filter = $('#excelStockFilter')?.value || 'ALL';
      return (excelStockBatch.rows || []).map((row, index) => ({ row, index })).filter(({ row }) =>
        !row.deleted && (filter === 'ALL' || (filter === 'READY' && row.status === 'ACCEPTED' && !row.committed)
          || (filter === 'REJECTED' && row.status === 'REJECTED') || (filter === 'SAVED' && row.committed))
        && (!query || `${row.sourceRow} ${row.partNumber} ${row.binLocation} ${row.reason}`.toUpperCase().includes(query)));
    };
    const renderExcelStockBatch = () => {
      if (!excelStockBatch) return;
      const rows = (excelStockBatch.rows || []).filter(row => !row.deleted); const accepted = rows.filter(row => row.status === 'ACCEPTED'); const rejected = rows.filter(row => row.status === 'REJECTED').length;
      $('#excelStockWorkspace').hidden = false;
      const editable = ['PENDING', 'PARTIALLY_COMMITTED'].includes(excelStockBatch.status);
      $('#excelTotalRows').textContent = rows.length; $('#excelAcceptedRows').textContent = accepted.filter(row => !row.committed).length;
      $('#excelInvalidPartsCount').textContent = rejected;
      $('#excelSavedRows').textContent = rows.filter(row => row.committed).length;
      $('#excelBatchLabel').textContent = `Batch ${excelStockBatch.batchId}`;
      const statusLabels = { PENDING: 'Pending review', PARTIALLY_COMMITTED: 'Partially uploaded', COMMITTED: 'Uploaded', REVERSED: 'Reversed', SUPERSEDED: 'Replaced', CANCELLED: 'All rows deleted' };
      $('#excelReviewStatus').textContent = statusLabels[excelStockBatch.status] || excelStockBatch.status;
      $('#excelReviewStatus').className = `excel-badge ${excelStockBatch.status === 'COMMITTED' ? 'accepted' : 'pending'}`;
      $('#excelStockStatus').textContent = excelStockBatch.status === 'COMMITTED' ? 'Uploaded to stock' : excelStockBatch.status === 'PARTIALLY_COMMITTED' ? 'Some parts uploaded' : excelStockBatch.status === 'REVERSED' ? 'Stock upload reversed' : 'Not uploaded to stock';
      $('#excelStockStatus').className = $('#excelReviewStatus').className;
      $('#excelFilterAll').textContent = `All (${rows.length})`;
      $('#excelStockUploadPanel').querySelectorAll('[data-excel-filter]').forEach(button => {
        const selected = button.dataset.excelFilter === $('#excelStockFilter').value;
        button.classList.toggle('active', selected); button.setAttribute('aria-selected', String(selected));
      });
      const visible = excelStockVisibleRows(); const pageSize = Number($('#excelRowsPerPage')?.value || 50); const pages = Math.max(1, Math.ceil(visible.length / pageSize));
      excelStockPage = Math.min(excelStockPage, pages); const start = (excelStockPage - 1) * pageSize; const pageRows = visible.slice(start, start + pageSize);
      $('#excelStockRows').innerHTML = pageRows.map(({ row, index }) => `<tr><td><input type="checkbox" data-excel-check="${index}" ${row.checked || row.committed ? 'checked' : ''} ${row.status !== 'ACCEPTED' || row.committed || !editable ? 'disabled' : ''} aria-label="Select valid part ${excelHtml(row.partNumber)}"></td><td class="part-cell"><span>${excelHtml(row.partNumber)}</span><small class="muted">Excel row ${excelHtml(row.sourceRow)}</small></td><td>${excelHtml(row.qty)}</td><td>${excelHtml(row.binLocation)}</td><td><span class="excel-stock-status ${row.status === 'REJECTED' ? 'rejected' : 'accepted'}">${row.committed ? 'Saved to scans' : row.validationStatus === 'DUPLICATE_STOCK' ? 'Already uploaded — review' : row.validationStatus === 'APPROVED_ADDITIONAL_QTY' ? 'Additional qty approved' : row.status === 'REJECTED' ? 'Needs correction' : 'Valid'}</span>${row.reason ? `<small class="excel-row-reason">${excelHtml(row.reason)}</small>` : ''}</td><td><div class="excel-row-actions"><button type="button" class="btn light excel-icon-button" data-excel-edit="${index}" ${row.committed || !editable ? 'disabled' : ''} title="Edit part" aria-label="Edit part ${excelHtml(row.partNumber)}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m16 3 5 5-12 12H4v-5L16 3Z M14 5l5 5"/></svg></button>${row.validationStatus === 'DUPLICATE_STOCK' && editable ? `<button type="button" class="btn light" data-excel-approve-duplicate="${index}" title="Confirm this is additional stock after checking the existing bin quantity">Approve additional qty</button>` : ''}</div></td></tr>`).join('') || '<tr><td colspan="6">No uploaded rows match this filter.</td></tr>';
      const selectable = pageRows.filter(({ row }) => row.status === 'ACCEPTED' && !row.committed);
      $('#excelSelectAllExceptions').checked = selectable.length > 0 && selectable.every(({ row }) => row.checked);
      $('#excelSelectAllExceptions').disabled = !editable || selectable.length === 0;
      $('#excelPageLabel').textContent = `Showing ${pageRows.length ? start + pageRows.length : 0} of ${visible.length}`; $('#excelPrevPage').disabled = excelStockPage <= 1; $('#excelNextPage').disabled = excelStockPage >= pages;
      $('#excelPrevPage').hidden = pages <= 1; $('#excelNextPage').hidden = pages <= 1;
      $('#excelConfirmUpload').disabled = !editable || !accepted.some(row => row.checked && !row.committed);
      $('#excelStockRows').querySelectorAll('button').forEach(control => { if (!editable) control.disabled = true; });
    };
    const saveExcelStockRows = async () => {
      const response = await api(`${excelStockApi}/batches/${encodeURIComponent(excelStockBatch.batchId)}/rows`, { method: 'PATCH', body: { rows: excelStockBatch.rows } });
      excelStockBatch = response.batch; renderExcelStockBatch();
      await loadExcelUploadHistory();
    };
    const excelHistory = window.ExcelUploadHistory.create({
      api, getDealer: excelSelectedDealer, isAdmin: isAdminUser, notify: excelStockNotice,
      onOpen: (batch, action) => {
        excelStockBatch = batch; excelStockPage = 1;
        $('#excelStockSearch').value = ''; $('#excelStockFilter').value = 'ALL';
        renderExcelStockBatch(); $('#excelStockWorkspace').scrollIntoView({ block: 'start', behavior: 'smooth' });
        if (action === 'edit') {
          const index = batch.rows.findIndex(row => !row.committed && !row.deleted);
          if (index >= 0) openExcelStockRowEdit(index);
        }
      },
      onChanged: async (batchId, action) => {
        if (excelStockBatch?.batchId !== batchId) return;
        if (action === 'delete') { excelStockBatch = null; $('#excelStockWorkspace').hidden = true; return; }
        const latest = await api(`${excelStockApi}/batches/${encodeURIComponent(batchId)}`);
        if (latest.batch.dealerCode === excelSelectedDealer()) { excelStockBatch = latest.batch; renderExcelStockBatch(); }
      }
    });
    const loadExcelUploadHistory = (show = false) => excelHistory.load(show);
    const openExcelStockRowEdit = (index) => {
      if (!excelStockBatch || !['PENDING', 'PARTIALLY_COMMITTED'].includes(excelStockBatch.status)) return;
      const row = excelStockBatch.rows[index]; if (!row || row.committed) return;
      excelEditingRow = index; $('#excelEditTitle').textContent = row.status === 'ACCEPTED' ? 'Edit Accepted Part' : 'Correct Rejected Part';
      $('#excelEditDialog').dataset.dealerCode = excelStockBatch.dealerCode || '';
      $('#excelEditDialog').dataset.batchId = excelStockBatch.batchId;
      $('#excelEditPart').value = row.partNumber || ''; $('#excelEditQty').value = row.qty || ''; $('#excelEditBin').value = row.binLocation || ''; $('#excelEditStatus').textContent = '';
      $('#excelEditDialog').showModal();
    };
    $('#excelStockUploadTab')?.addEventListener('click', openExcelUploadTab);
    $('#excelUploadHistoryBtn')?.addEventListener('click', () => {
      const panel = $('#excelHistoryPanel');
      panel.hidden = !panel.hidden;
      $('#excelUploadHistoryBtn').setAttribute('aria-expanded', String(!panel.hidden));
      if (!panel.hidden) loadExcelUploadHistory(true).catch(error => excelStockNotice(error.message, true));
    });
    document.querySelector('#excelStockUploadPanel .excel-upload-actions a')?.addEventListener('click', (event) => {
      event.preventDefault(); downloadExcelStockFile(`${excelStockApi}/template`, 'daksh-stock-upload-template.xlsx').catch(error => excelStockNotice(error.message, true));
    });
    $('#excelStockFile')?.addEventListener('change', (event) => {
      excelSelectedFile = event.target.files?.[0] || null;
      $('#excelSelectedFileName').textContent = excelSelectedFile?.name || 'No sheet selected';
      $('#excelSelectedFileName').hidden = !excelSelectedFile; $('#excelUploadFileBtn').hidden = !excelSelectedFile;
      $('#excelUploadFileBtn').disabled = !excelSelectedFile || !excelSelectedDealer() || excelUploadInProgress;
      if (excelSelectedFile) excelStockNotice('Sheet selected. Click Upload Sheet to validate and save it in history.');
    });
    $('#excelUploadFileBtn')?.addEventListener('click', async () => {
      const file = excelSelectedFile; if (!file || excelUploadInProgress) return;
      excelUploadInProgress = true; $('#excelUploadFileBtn').disabled = true; $('#excelStockFile').disabled = true;
      try {
        const dealerCode = excelSelectedDealer(); if (!dealerCode) throw new Error('Select a dealer first.');
        const body = new FormData(); body.append('file', file); body.append('dealerCode', dealerCode);
        excelStockNotice('Validating rows against Part Master and current bin stock…');
        const response = await api(`${excelStockApi}/preview`, { method: 'POST', body }); excelStockBatch = response.batch; excelStockPage = 1;
        $('#excelStockSearch').value = ''; $('#excelStockFilter').value = 'ALL';
        excelSelectedFile = null; $('#excelStockFile').value = ''; $('#excelSelectedFileName').textContent = `Uploaded: ${file.name}`;
        $('#excelSelectedFileName').hidden = true; $('#excelUploadFileBtn').hidden = true;
        renderExcelStockBatch(); await loadExcelUploadHistory();
        excelStockNotice('Review all rows below. Correct any rejected part, select valid rows, then save them to Recent Scan History.');
      } catch (error) { excelStockNotice(error.message || 'The file could not be validated.', true); }
      finally {
        excelUploadInProgress = false; $('#excelStockFile').disabled = !excelSelectedDealer();
        $('#excelUploadFileBtn').disabled = !excelSelectedFile || !excelSelectedDealer();
      }
    });
    $('#excelStockRows')?.addEventListener('change', async (event) => {
      const index = Number(event.target.dataset.excelCheck); if (!Number.isInteger(index) || !excelStockBatch) return;
      excelStockBatch.rows[index].checked = event.target.checked; try { await saveExcelStockRows(); } catch (error) { excelStockNotice(error.message, true); }
    });
    document.addEventListener('click', async (event) => {
      const edit = event.target.closest('[data-excel-edit]'); if (edit) { openExcelStockRowEdit(Number(edit.dataset.excelEdit)); return; }
      const remove = event.target.closest('[data-excel-delete]'); if (remove) {
        if (!excelStockBatch || remove.disabled) return;
        const row = excelStockBatch.rows[Number(remove.dataset.excelDelete)]; if (!row || row.deleted) return;
        const note = row.committed ? 'This will undo its uploaded stock. Deletion is blocked if dependent stock activity exists.' : 'This part will be excluded from the upload.';
        if (!window.confirm(`Delete ${row.partNumber} (${row.qty} units in ${row.binLocation})? ${note}`)) return;
        remove.disabled = true;
        try {
          const response = await api(`${excelStockApi}/batches/${encodeURIComponent(excelStockBatch.batchId)}/rows/${row.sourceRow}`, { method: 'DELETE', body: { dealerCode: excelStockBatch.dealerCode } });
          excelStockBatch = response.batch; renderExcelStockBatch(); await loadExcelUploadHistory(); excelStockNotice(response.message);
        } catch (error) { remove.disabled = false; excelStockNotice(error.message, true); }
        return;
      }
      const open = event.target.closest('[data-excel-open-batch]'); if (open) {
        try { const response = await api(`${excelStockApi}/batches/${encodeURIComponent(open.dataset.excelOpenBatch)}`); excelStockBatch = response.batch; excelStockPage = 1; renderExcelStockBatch(); }
        catch (error) { excelStockNotice(error.message, true); }
      }
      const reverse = event.target.closest('[data-excel-reverse]'); if (reverse) {
        if (!window.confirm(`Record a stock reversal for batch ${reverse.dataset.excelReverse}? This requires the uploaded units to remain available in their original bins.`)) return;
        try {
          const response = await api(`${excelStockApi}/batches/${encodeURIComponent(reverse.dataset.excelReverse)}/reverse`, { method: 'POST', body: { dealerCode: excelSelectedDealer() } });
          excelStockNotice(`${response.reversedRows} reversal transactions recorded (${response.reversedQty} units).`); await loadExcelUploadHistory();
        } catch (error) { excelStockNotice(error.message, true); }
      }
    });
    $('#excelSaveCorrection')?.addEventListener('click', async (event) => {
      event.preventDefault(); if (!excelStockBatch || excelEditingRow < 0) return;
      const row = excelStockBatch.rows[excelEditingRow];
      row.partNumber = $('#excelEditPart').value; row.qty = $('#excelEditQty').value; row.binLocation = $('#excelEditBin').value;
      row.checked = false; row.duplicateAcknowledged = false; row.correctedPartNumber = ''; row.correctedQty = undefined; row.correctedBinLocation = '';
      try {
        await saveExcelStockRows();
        let validated = excelStockBatch.rows[excelEditingRow];
        if (validated.status === 'ACCEPTED' && !validated.committed) {
          validated.checked = true;
          await saveExcelStockRows();
          validated = excelStockBatch.rows[excelEditingRow];
        }
        $('#excelEditDialog').close();
        excelStockNotice(validated.status === 'ACCEPTED'
          ? 'Part validated and selected. Save valid rows to add it to Recent Scan History.'
          : `Part still needs correction: ${validated.reason}`);
      }
      catch (error) { $('#excelEditStatus').textContent = error.message; }
    });
    $('#excelStockSearch')?.addEventListener('input', () => { excelStockPage = 1; renderExcelStockBatch(); });
    $('#excelStockUploadPanel')?.addEventListener('click', async event => {
      const approve = event.target.closest('[data-excel-approve-duplicate]');
      if (approve && excelStockBatch) {
        const row = excelStockBatch.rows[Number(approve.dataset.excelApproveDuplicate)];
        if (!row || row.validationStatus !== 'DUPLICATE_STOCK') return;
        if (!window.confirm(`Already uploaded: ${row.partNumber}, ${row.qty} units in ${row.binLocation}. Current bin balance: ${row.existingQty || 0}. Check the physical bin. Add these as additional units to the existing scan record?`)) return;
        row.duplicateAcknowledged = true; row.checked = true;
        try {
          await saveExcelStockRows();
          const updated = excelStockBatch.rows.find(item => item.sourceRow === row.sourceRow);
          excelStockNotice(updated?.status === 'ACCEPTED' ? 'Additional quantity approved and selected. Save valid rows to update the existing bin stock.' : updated?.reason || 'The duplicate still needs review.', updated?.status !== 'ACCEPTED');
        } catch (error) { excelStockNotice(error.message, true); }
        return;
      }
      const filter = event.target.closest('[data-excel-filter]'); if (!filter) return;
      $('#excelStockFilter').value = filter.dataset.excelFilter; excelStockPage = 1; renderExcelStockBatch();
    });
    $('#excelStockFilter')?.addEventListener('change', () => { excelStockPage = 1; renderExcelStockBatch(); });
    $('#excelRowsPerPage')?.addEventListener('change', () => { excelStockPage = 1; renderExcelStockBatch(); });
    $('#excelPrevPage')?.addEventListener('click', () => { excelStockPage = Math.max(1, excelStockPage - 1); renderExcelStockBatch(); });
    $('#excelNextPage')?.addEventListener('click', () => { excelStockPage += 1; renderExcelStockBatch(); });
    $('#excelSelectAllExceptions')?.addEventListener('change', (event) => {
      excelStockVisibleRows().forEach(({ row }) => { if (row.status === 'ACCEPTED' && !row.committed) row.checked = event.target.checked; });
      saveExcelStockRows().catch(error => excelStockNotice(error.message, true));
    });
    $('#excelExceptionsDownload')?.addEventListener('click', () => { if (excelStockBatch) downloadExcelStockFile(`${excelStockApi}/batches/${encodeURIComponent(excelStockBatch.batchId)}/exceptions.xlsx`, `${excelStockBatch.batchId}-all-exceptions.xlsx`).catch(error => excelStockNotice(error.message, true)); });
    $('#excelSelectedExceptionsDownload')?.addEventListener('click', () => {
      if (!excelStockBatch) return;
      const sourceRows = excelStockBatch.rows.filter(row => (row.status === 'REJECTED' || row.validationStatus === 'DUPLICATE_RECORD') && row.exceptionSelected).map(row => row.sourceRow).join(',');
      if (sourceRows) downloadExcelStockFile(`${excelStockApi}/batches/${encodeURIComponent(excelStockBatch.batchId)}/exceptions.xlsx?sourceRows=${encodeURIComponent(sourceRows)}`, `${excelStockBatch.batchId}-selected-exceptions.xlsx`).catch(error => excelStockNotice(error.message, true));
    });
    $('#excelConfirmUpload')?.addEventListener('click', async () => {
      if (!excelStockBatch) return;
      const validRows = excelStockBatch.rows.filter(row => row.status === 'ACCEPTED' && row.checked && !row.committed && !row.deleted);
      const pendingRows = excelStockBatch.rows.filter(row => row.status === 'REJECTED' && !row.deleted);
      if (!validRows.length || !window.confirm(`Save ${validRows.length} valid row(s) to ${excelStockBatch.dealerCode}? ${pendingRows.length} exception row(s) will remain pending for correction.`)) return;
      try {
        const response = await api(`${excelStockApi}/batches/${encodeURIComponent(excelStockBatch.batchId)}/confirm`, { method: 'POST', body: { dealerCode: excelSelectedDealer() } });
        const latest = await api(`${excelStockApi}/batches/${encodeURIComponent(excelStockBatch.batchId)}`); excelStockBatch = latest.batch; renderExcelStockBatch(); await loadExcelUploadHistory();
        state.scanHistoryPage = 1;
        await loadScanHistory().catch(error => console.warn('[EXCEL UPLOAD] Scan history refresh failed:', error));
        refreshScanViewsSoon();
        excelStockNotice(`Saved ${response.acceptedRows} rows (${response.uploadedQty} units) to Recent Scan History. ${response.rejectedRows} rows still need correction.`);
      } catch (error) { excelStockNotice(error.message, true); }
    });
    $('#excelEditPart')?.addEventListener('input', async (event) => {
      const query = clean(event.target.value); if (query.length < 2) return;
      try {
        const response = await api(`/api/parts/suggestions?${new URLSearchParams({ q: query, dealerCode: excelStockBatch?.dealerCode || excelSelectedDealer(), limit: '10' })}`);
        const options = response.parts || response.suggestions || response.rows || [];
        $('#excelMasterPartSuggestions').innerHTML = options.map(part => `<option value="${excelHtml(part.partNumber || part.part || '')}">${excelHtml(part.partDescription || part.partName || '')}</option>`).join('');
      } catch (_) { /* Suggestions are optional; backend validation remains authoritative. */ }
    });
    $('#regularPartTab')?.addEventListener('click', () => setManualEntryTab('regular'));
    $('#localPartTab')?.addEventListener('click', () => setManualEntryTab('local'));
    $('#localPartClearBtn')?.addEventListener('click', () => resetLocalPartForm({ focus: true }));
    $('#localPartForm [name="dealerCode"]')?.addEventListener('change', syncLocalPartFormIdentity);
    $('#localPartForm [name="binLocation"]')?.addEventListener('input', (event) => {
      const partNumber = $('#localPartForm [name="partNumber"]');
      if (partNumber) partNumber.disabled = !clean(event.target.value);
    });
    $('#localPartForm [name="partNumber"]')?.addEventListener('blur', (event) => {
      event.target.value = clean(event.target.value).toUpperCase();
    });
    $('#localPartHistoryRefreshBtn')?.addEventListener('click', () => loadLocalPartHistory({ page: state.localPartPage }).catch((error) => toast(error.message, 'error')));
    const localPartHistoryFilters = $('#localPartHistoryFilters');
    const scheduleLocalPartHistory = (delay = 300) => {
      clearTimeout(state.localPartFilterTimer);
      state.localPartPage = 1;
      state.localPartFilterTimer = setTimeout(() => {
        loadLocalPartHistory({ page: 1 }).catch((error) => toast(error.message, 'error'));
      }, delay);
    };
    localPartHistoryFilters?.addEventListener('submit', (event) => {
      event.preventDefault();
      scheduleLocalPartHistory(0);
    });
    localPartHistoryFilters?.addEventListener('change', () => scheduleLocalPartHistory(120));
    localPartHistoryFilters?.addEventListener('input', (event) => {
      if (event.target.matches('input[type="date"], select')) return;
      scheduleLocalPartHistory(350);
    });
    $('#localPartHistoryRows')?.addEventListener('click', (event) => {
      const editButton = event.target.closest('.local-part-edit');
      const deleteButton = event.target.closest('.local-part-delete');
      if (editButton) editLocalPart(editButton.dataset.id).catch((error) => toast(error.message, 'error'));
      if (deleteButton) deleteLocalPart(deleteButton.dataset.id).catch((error) => toast(error.message, 'error'));
    });
    $('#localPartPrevPage')?.addEventListener('click', () => loadLocalPartHistory({ page: Math.max(1, state.localPartPage - 1) }).catch((error) => toast(error.message, 'error')));
    $('#localPartNextPage')?.addEventListener('click', () => loadLocalPartHistory({ page: Math.min(state.localPartTotalPages, state.localPartPage + 1) }).catch((error) => toast(error.message, 'error')));
    $('#barcodeScanForm').addEventListener('submit', (event) => {
      event.preventDefault();
      if (String($('#barcodeRaw').value || '').trim()) scheduleBarcodeAutosave(0);
      else saveBarcodeManualScan().catch((error) => toast(error.message, 'error'));
    });
    $('#focusScanner')?.addEventListener('click', () => {
      const rawInput = $('#barcodeRaw');
      (rawInput?.disabled ? $('#barcodeBinLocation') : rawInput)?.focus();
    });
    $('#barcodeRaw').addEventListener('input', () => {
      fillBarcodePartFromRaw();
      scheduleBarcodeAutosave(200);
    });
    $('#barcodeRaw').addEventListener('paste', () => {
      // Clipboard insertion happens after the paste event; schedule after it
      // so pasted unique UPI values follow the same automatic save path as a scanner.
      setTimeout(() => { fillBarcodePartFromRaw(); scheduleBarcodeAutosave(20); }, 0);
    });
    $('#barcodeRaw').addEventListener('keydown', (event) => {
      if (['Enter', 'Tab'].includes(event.key) && !event.shiftKey) {
        event.preventDefault();
        scheduleBarcodeAutosave(20);
      }
    });
    $('#barcodeRaw').addEventListener('change', () => scheduleBarcodeAutosave(35));
    ['regdNo', 'jobCardNo'].forEach(name => $('#barcodeScanForm').elements[name]?.addEventListener('change', () => scheduleBarcodeAutosave(35)));
    $$('.scan-type-button').forEach((button) => {
      button.addEventListener('click', () => {
        const select = $('#barcodeScanForm [name="type"]');
        if (!select || select.value === button.dataset.scanType) return;
        select.value = button.dataset.scanType;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    });
    $$('#manualScanForm [name="type"], #barcodeScanForm [name="type"]').forEach((select) => {
      updateScanTypeFields(select.closest('form'));
      select.addEventListener('change', () => {
        if (select.closest('form')?.id === 'barcodeScanForm' && ['OUTWARD', 'FITTED'].includes(select.value)) {
          select.closest('form').elements.binLocation.value = '';
          localStorage.removeItem(BARCODE_LAST_BIN_KEY);
        }
        updateScanTypeFields(select.closest('form'));
        if (select.closest('form')?.id === 'manualScanForm' && ['OUTWARD', 'FITTED', 'DAMAGE'].includes(select.value)) {
          lookupManualSourceBins(select.closest('form')).catch(console.warn);
        }
        if (select.closest('form')?.id === 'barcodeScanForm') {
          loadBarcodeManualOutwardBins(select.closest('form')).catch(console.warn);
        }
        if (select.closest('form')?.id === 'barcodeScanForm' && select.value === 'INWARD') {
          validateBarcodeSourceBin().catch(console.warn);
          select.closest('form').elements.binLocation.focus();
        }
        if (['OUTWARD', 'FITTED'].includes(String(select.value || '').toUpperCase())) {
          const form = select.closest('form');
          if (form?.id === 'barcodeScanForm') form.elements.rawScan.focus();
          else form?.querySelector('[name="part"]')?.focus();
        }
        if (select.closest('#barcodeScanForm')) scheduleBarcodeAutosave(35);
      });
    });
    $('#manualSyncBtn').addEventListener('click', runSync);
    $('#homeManualSyncBtn')?.addEventListener('click', runSync);
    $('#quickActionStartScan')?.addEventListener('click', () => {
      openView('scan');
      setTimeout(() => {
        const rawInput = $('#barcodeRaw');
        (rawInput?.disabled ? $('#barcodeBinLocation') : rawInput)?.focus();
      }, 0);
    });
    $('#quickActionManualEntry')?.addEventListener('click', () => {
      openView('scan');
      setTimeout(() => {
        const partField = $('#barcodeScanForm').elements.part;
        const nextField = partField?.disabled
          ? $('#barcodeBinLocation')
          : partField;
        nextField?.focus();
      }, 0);
    });
    $('#dashboardViewAllScans')?.addEventListener('click', () => {
      openView('scan');
      setTimeout(() => {
        $('#scanHistorySearchBtn')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 0);
    });
    $('#dashboardRefreshButton')?.addEventListener('click', () => {
      loadDashboard({ force: true }).catch((error) => toast(error.message, 'error'));
    });
    $('#dashboardDateRange')?.addEventListener('change', () => {
      updateDashboardScopeSummary();
      invalidateDashboardScope();
      if ($('#dashboard')?.classList.contains('active')) loadDashboard().catch((error) => toast(error.message, 'error'));
    });
    $('#dashboardViewBins')?.addEventListener('click', () => openView('reports'));
    $('#dashboardAnalysisQuantity')?.addEventListener('click', () => { dashboardAnalysisMode = 'quantity'; renderDashboardAnalysis(); });
    $('#dashboardAnalysisValue')?.addEventListener('click', () => { dashboardAnalysisMode = 'value'; renderDashboardAnalysis(); });
    $('#dashboardViewReconciliation')?.addEventListener('click', () => {
      state.reconDashboardDrilldown = '';
      openView('reconciliation');
      loadReconciliation().catch((error) => toast(error.message, 'error'));
    });
    $('#quickActionViewReports')?.addEventListener('click', () => openView('reports'));
    $('#quickActionBinTransfer')?.addEventListener('click', () => openView('binTransfer'));
    $('#quickActionSyncNow')?.addEventListener('click', () => runSync().catch((error) => toast(error.message, 'error')));
    $('#quickActionRepairSync')?.addEventListener('click', () => repairSyncStatus().catch((error) => toast(error.message, 'error')));
    $('#syncCenterManualBtn').addEventListener('click', runSync);
    $('#syncCenterRetryBtn').addEventListener('click', () => syncPendingQueue({ includeFailed: true }).catch((error) => toast(error.message, 'error')));
    $('#syncDebugRefreshBtn')?.addEventListener('click', () => loadLatestSyncDebug().catch((error) => toast(error.message, 'error')));
    $('#clearSyncLogBtn').addEventListener('click', () => {
      localStorage.removeItem(scopedStorageKey(SYNC_LOG_KEY));
      renderSyncLog();
    });
    $('#clearSyncQueue').addEventListener('click', () => { $('#mobileSyncQueue').value = ''; });
    ['autoSyncToggle', 'homeAutoSyncToggle', 'syncCenterAutoToggle'].forEach((id) => {
      const node = $(`#${id}`);
      if (node) node.addEventListener('change', () => setAutoSyncState());
    });
    $$('.dealerSelect').forEach((select) => {
      select.addEventListener('change', () => {
        syncDealerSelectDisplay(select);
        if (select.closest('#scanHistoryFilters')) return;
        if (select.id === 'activeDealerSwitch') {
          switchActiveDealer(select.value).catch((error) => toast(error.message, 'error'));
          return;
        }
        if (select.id === 'dashboardDealerSelect' || select.id === 'dashboardAuditDealerSelect') {
          setActiveDealerId(select.value);
          state.dealerSwitching = true;
          const switchVersion = dealerContextVersion;
          state.dashboardDealerCode = cleanDealerCode(select.value || '');
          invalidateDashboardScope();
          ['#dashboardDealerSelect', '#dashboardAuditDealerSelect'].forEach((selector) => {
            const dashboardSelect = $(selector);
            if (dashboardSelect && dashboardSelect !== select && state.dashboardDealerCode) {
              setDealerSelectValue(dashboardSelect, state.dashboardDealerCode);
              syncDealerSelectDisplay(dashboardSelect);
            }
          });
          if (select.id === 'dashboardDealerSelect') syncScanDealerScope(state.dashboardDealerCode, select);
          state.activeAudit = null;
          updateDashboardScopeSummary();
          state.reportCache.clear();
          const jobs = [];
          if (state.dashboardDealerCode) jobs.push(loadActiveAudit({ dealerCode: state.dashboardDealerCode, silent: true, allowMissing: true }));
          if ($('#reports')?.classList.contains('active') && isProductGroupSummaryReport()) jobs.push(loadReport({ forceRefresh: true }));
          if ($('#scan')?.classList.contains('active')) jobs.push(loadScanHistory());
          Promise.all(jobs).then(async () => {
            if (switchVersion === dealerContextVersion) state.dealerSwitching = false;
            if ($('#dashboard')?.classList.contains('active')) await loadDashboard().catch((error) => toast(error.message, 'error'));
          }).catch((error) => {
            toast(error.message, 'error');
          });
          return;
        }
        if (select.closest('#binLabelForm')) {
          const dealerCode = cleanDealerCode(select.value || '');
          $$('.bin-transfer-dealer').forEach((dealerSelect) => {
            if (dealerSelect !== select) dealerSelect.value = dealerCode;
          });
          loadBinLabelBins(dealerCode).catch((error) => toast(error.message, 'error'));
          return;
        }
        if (select.classList.contains('bin-transfer-dealer')) {
          const dealerCode = cleanDealerCode(select.value || '');
          $$('.bin-transfer-dealer').forEach((dealerSelect) => {
            if (dealerSelect !== select) dealerSelect.value = dealerCode;
          });
          setBinTransferLoading(dealerCode ? 'Loading bin locations...' : 'Select Dealer Code');
          loadBinTransferBins(dealerCode)
            .then(() => {
              if ($('#binTransferHistoryTab')?.classList.contains('active')) return loadBinTransferHistory();
            })
            .catch((error) => toast(error.message, 'error'));
          return;
        }
        if (select.closest('#scan')) {
          const dealerCode = cleanDealerCode(select.value || '');
          syncScanDealerScope(dealerCode, select);
          restoreManualScanBin();
          // History filter selects have their own refresh listener below.
          if (!select.closest('#scanHistoryFilters')) {
            loadScanHistory().catch((error) => toast(error.message, 'error'));
          }
        }
        if (select.closest('#barcodeScanForm')) {
          $('#barcodeBinLocation').value = '';
          localStorage.removeItem(BARCODE_LAST_BIN_KEY);
          state.scanHistoryPage = 1;
          loadBarcodeBins().catch((error) => toast(error.message, 'error'));
          restoreBarcodeScanDefaults();
        }
        loadPairingQr().catch((error) => toast(error.message, 'error'));
        sendHeartbeat().catch(console.warn);
      });
    });
    $$('.bin-transfer-from').forEach((select) => syncSourceBinPicker(select));
    $$('.bin-transfer-source-trigger').forEach((button) => button.addEventListener('click', () => {
      const menu = $('.bin-transfer-source-menu', button.parentElement);
      if (menu) { menu.hidden = !menu.hidden; button.setAttribute('aria-expanded', String(!menu.hidden)); }
    }));
    $$('.bin-transfer-source-picker').forEach((picker) => {
      $('.bin-transfer-source-search', picker)?.addEventListener('input', () => {
        const select = $('.bin-transfer-from', picker);
        if (select) syncSourceBinPicker(select);
      });
      picker.addEventListener('change', (event) => {
        const select = $('.bin-transfer-from', picker);
        if (!select) return;
        if (event.target.classList.contains('bin-transfer-source-all')) {
          const search = String($('.bin-transfer-source-search', picker)?.value || '').trim();
          if (!search) {
            setSourceBins(select, event.target.checked ? ['ALL'] : []);
          } else {
            const matchingValues = filterBinSearch(
              Array.from(select.options).filter((option) => option.value && option.value !== 'ALL'),
              search
            ).map((option) => option.value);
            const selected = Array.from(select.selectedOptions).map((option) => option.value);
            const current = selected.includes('ALL')
              ? Array.from(select.options).map((option) => option.value).filter((value) => value && value !== 'ALL')
              : selected;
            const next = new Set(current);
            matchingValues.forEach((bin) => event.target.checked ? next.add(bin) : next.delete(bin));
            setSourceBins(select, Array.from(next));
          }
        } else if (event.target.dataset.sourceBin) {
          const selected = Array.from(select.selectedOptions).map((option) => option.value);
          const current = selected.includes('ALL') ? Array.from(select.options).map((option) => option.value).filter((value) => value !== 'ALL') : selected;
          const next = new Set(current);
          if (event.target.checked) next.add(event.target.dataset.sourceBin);
          else next.delete(event.target.dataset.sourceBin);
          setSourceBins(select, Array.from(next));
        }
        loadBinTransferParts(activeBinTransferForm()).catch((error) => toast(error.message, 'error'));
      });
    });
    document.addEventListener('pointerdown', (event) => {
      $$('.bin-transfer-source-picker').forEach((picker) => {
        if (picker.contains(event.target)) return;
        const menu = $('.bin-transfer-source-menu', picker);
        const trigger = $('.bin-transfer-source-trigger', picker);
        if (menu && !menu.hidden) {
          menu.hidden = true;
          trigger?.setAttribute('aria-expanded', 'false');
        }
      });
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      $$('.bin-transfer-source-picker').forEach((picker) => {
        const menu = $('.bin-transfer-source-menu', picker);
        const trigger = $('.bin-transfer-source-trigger', picker);
        if (menu && !menu.hidden) {
          menu.hidden = true;
          trigger?.setAttribute('aria-expanded', 'false');
          trigger?.focus();
        }
      });
    });
    $$('.bin-transfer-to').forEach((select) => {
      select.addEventListener('change', () => {
        $$('.bin-transfer-to').forEach((toSelect) => {
          if (toSelect !== select) toSelect.value = select.value;
        });
        syncBinTransferRowDestinations({ selectedOnly: true });
      });
    });
    $('#binTransferCreateDestinationBtn')?.addEventListener('click', async () => {
      try {
      const { dealerCode } = binTransferCriteria(activeBinTransferForm());
      if (!dealerCode) return toast('Select a dealer before creating a destination bin.', 'error');
      const binCode = cleanDealerCode(window.prompt('Enter a new destination bin code. It will be active and available for transfer immediately.', '') || '');
      if (!binCode) return;
      const response = await api('/api/bin-transfer/destination-bins', {
        method: 'POST', body: { dealerCode, binCode }
      });
      state.binTransferExplicitDestinationBin = response.binCode;
      await refreshBinTransferDestinationEligibility();
      applyDestinationBinOptions({ bins: state.binTransferDestinationBins || [] }, response.binCode);
      $$('.bin-transfer-row-to').forEach((select) => {
        select.dataset.preferredValue = response.binCode;
        if (select.dataset.optionsLoaded === 'true') {
          prepareBinTransferDestinationSelect(select, response.binCode);
          select.value = response.binCode;
        }
        select.dataset.manual = '';
      });
      toast(response.message || `${response.binCode} is ready for this transfer.`, 'success');
      } catch (error) { toast(error.message, 'error'); }
    });
    $('#binTransferPartsRows')?.addEventListener('focusin', (event) => {
      if (event.target.classList.contains('bin-transfer-row-to')) {
        prepareBinTransferDestinationSelect(event.target);
      }
    });
    $('#binTransferPartsRows')?.addEventListener('change', (event) => {
      const row = event.target.closest('tr');
      if (!row) return;
      if (event.target.classList.contains('bin-transfer-check') && event.target.checked) {
        const select = $('.bin-transfer-row-to', row);
        if (select && select.dataset.manual !== 'true') {
          select.dataset.preferredValue = selectedMainDestinationBin();
          if (select.dataset.optionsLoaded === 'true') select.value = selectedMainDestinationBin();
        }
      }
      if (event.target.classList.contains('bin-transfer-row-to')) {
        event.target.dataset.manual = event.target.value ? 'true' : '';
      }
      if (event.target.classList.contains('bin-transfer-check')) {
        refreshBinTransferDestinationEligibility().catch((error) => toast(error.message, 'error'));
      }
    });
    $('#binTransferShowPartsBtn')?.addEventListener('click', () => {
      loadBinTransferParts($('#binTransferForm')).catch((error) => toast(error.message, 'error'));
    });
    $('#binTransferForm')?.addEventListener('submit', (event) => event.preventDefault());
    let sourceBinSearchTimer = null;
    $('#binTransferPartSearch')?.addEventListener('input', () => {
      clearTimeout(sourceBinSearchTimer);
      sourceBinSearchTimer = setTimeout(() => loadBinTransferParts($('#binTransferForm')).catch((error) => toast(error.message, 'error')), 200);
    });
    let sourceBinFilterTimer = null;
    $('.bin-transfer-source-search')?.addEventListener('input', () => {
      clearTimeout(sourceBinFilterTimer);
      sourceBinFilterTimer = setTimeout(() => {
        const select = $('.bin-transfer-from');
        if (select) syncSourceBinPicker(select);
      }, 200);
    });
    let destinationBinFilterTimer = null;
    $('.bin-transfer-destination-search')?.addEventListener('input', () => {
      clearTimeout(destinationBinFilterTimer);
      destinationBinFilterTimer = setTimeout(() => {
        applyDestinationBinOptions({ bins: state.binTransferDestinationBins || [] }, selectedMainDestinationBin());
      }, 200);
    });
    $('#binTransferShowHistoryBtn')?.addEventListener('click', () => loadBinTransferHistory().catch((error) => toast(error.message, 'error')));
    $('#binTransferExportHistoryBtn')?.addEventListener('click', () => {
      const query = queryFromForm($('#binTransferHistoryFilters'));
      downloadGet(`/api/bin-transfer/history${query ? `?${query}&` : '?'}format=excel`, 'Daksh_Bin_Transfer_History.xlsx').catch((error) => toast(error.message, 'error'));
    });
    $('#binTransferExportPartsBtn')?.addEventListener('click', () => {
      const { dealerCode, fromBin, fromBins, allSourceBins } = binTransferCriteria($('#binTransferForm'));
      const partNumber = $('#binTransferPartSearch')?.value || '';
      if (!dealerCode || !fromBins.length) return toast('Select one or more Source Bins before exporting parts.', 'error');
      const query = new URLSearchParams({ dealerCode, format: 'excel' });
      if (allSourceBins) query.set('sourceBin', 'ALL');
      else if (fromBins.length) fromBins.forEach((bin) => query.append('sourceBins', bin));
      else if (fromBin) query.set('sourceBin', fromBin);
      if (partNumber) query.set('partNumber', partNumber);
      downloadGet(`/api/bin-transfer/parts?${query.toString()}`, 'Daksh_Bin_Transfer_Parts.xlsx').catch((error) => toast(error.message, 'error'));
    });
    $('#binTransferSelectAll')?.addEventListener('change', (event) => {
      $$('.bin-transfer-check', $('#binTransferMainTab')).forEach((box) => { box.checked = event.target.checked; });
      syncBinTransferRowDestinations({ selectedOnly: true });
      refreshBinTransferDestinationEligibility().catch((error) => toast(error.message, 'error'));
    });
    $('#binTransferSelectAllBtn')?.addEventListener('click', () => {
      $$('.bin-transfer-check', $('#binTransferMainTab')).forEach((box) => { box.checked = true; });
      if ($('#binTransferSelectAll')) $('#binTransferSelectAll').checked = true;
      syncBinTransferRowDestinations({ selectedOnly: true });
      refreshBinTransferDestinationEligibility().catch((error) => toast(error.message, 'error'));
    });
    $('#binTransferClearSelectionBtn')?.addEventListener('click', () => {
      $$('.bin-transfer-check', $('#binTransferMainTab')).forEach((box) => { box.checked = false; });
      if ($('#binTransferSelectAll')) $('#binTransferSelectAll').checked = false;
      refreshBinTransferDestinationEligibility().catch((error) => toast(error.message, 'error'));
    });
    $('#binTransferDeleteSelectedBtn')?.addEventListener('click', () => {
      deleteBinTransferStock().catch((error) => toast(error.message, 'error'));
    });
    $('#binTransferDeleteBinBtn')?.addEventListener('click', () => {
      deleteBinTransferStock({ wholeBin: true }).catch((error) => toast(error.message, 'error'));
    });
    $('#refreshBinTransferHistory')?.addEventListener('click', () => loadBinTransferHistory().catch((error) => toast(error.message, 'error')));
    $('#refreshBinTransferBtn')?.addEventListener('click', () => {
      const activePanelId = $('.bin-transfer-panel.active')?.id || '';
      if (activePanelId === 'binSequenceTab') {
        loadBins()
          .then(() => toast('Bin Master refreshed'))
          .catch((error) => toast(error.message, 'error'));
        return;
      }
      if (activePanelId === 'binTransferHistoryTab') {
        loadBinTransferHistory()
          .then(() => toast('Transfer history refreshed'))
          .catch((error) => toast(error.message, 'error'));
        return;
      }
      if (activePanelId === 'binLabelPrintTab') {
        loadPlainBinOptions()
          .then(() => { schedulePlainBinPreview(); toast('Bin labels refreshed'); })
          .catch((error) => toast(error.message, 'error'));
        return;
      }
      const dealerCode = binTransferCriteria().dealerCode;
      loadBinTransferBins(dealerCode)
        .then(() => toast('Bin Transfer refreshed'))
        .catch((error) => toast(error.message, 'error'));
    });
    $('#binTransferSubmitSelectedBtn')?.addEventListener('click', () => submitUnifiedBinTransfer().catch((error) => toast(error.message, 'error')));
    let scanHistoryFilterTimer = null;
    $('#scanHistoryFilters').addEventListener('submit', (event) => {
      event.preventDefault();
      clearTimeout(scanHistoryFilterTimer);
      state.scanHistorySelectAllMatching = false;
      state.scanHistoryPage = 1;
      loadScanHistory().catch((error) => toast(error.message, 'error'));
    });
    $('#scanHistoryClearBtn')?.addEventListener('click', () => {
      clearTimeout(scanHistoryFilterTimer);
      const form = $('#scanHistoryFilters');
      form.reset();
      if (isAdminUser()) setDealerSelectValue(form.elements.dealerCode, 'ALL');
      syncDealerSelectDisplay(form.elements.dealerCode);
      state.scanHistorySelectAllMatching = false;
      state.scanHistoryPage = 1;
      loadScanHistory().catch((error) => toast(error.message, 'error'));
    });
    $('#scanHistoryViewFullReportBtn')?.addEventListener('click', () => {
      const reportType = $('#reportTypeSelect');
      if (reportType) reportType.value = 'scan-register';
      openView('reports');
    });
    $('#scanHistoryPrev')?.addEventListener('click', () => {
      state.scanHistoryPage = Math.max(1, (state.scanHistoryPage || 1) - 1);
      loadScanHistory().catch((error) => toast(error.message, 'error'));
    });
    $('#scanHistoryNext')?.addEventListener('click', () => {
      state.scanHistoryPage = Math.min(state.scanHistoryPagination?.totalPages || 1, (state.scanHistoryPage || 1) + 1);
      loadScanHistory().catch((error) => toast(error.message, 'error'));
    });
    $$('#scanHistoryFilters input, #scanHistoryFilters select').forEach((field) => {
      field.addEventListener(field.tagName === 'SELECT' ? 'change' : 'input', () => {
        clearTimeout(scanHistoryFilterTimer);
        state.scanHistorySelectAllMatching = false;
        scanHistoryFilterTimer = setTimeout(() => {
          state.scanHistoryPage = 1;
          loadScanHistory().catch((error) => toast(error.message, 'error'));
        }, field.tagName === 'SELECT' ? 0 : 400);
      });
    });
    bindScanHistorySelection();
    $('#scanHistoryDeleteSelectedBtn')?.addEventListener('click', () => deleteSelectedScans().catch((error) => toast(error.message, 'error')));
    $('#scanHistoryDeleteUnknownBtn')?.addEventListener('click', () => cleanUnknownParts({}).catch((error) => toast(error.message, 'error')));
    $('#scanHistoryDeleteDealerBtn')?.addEventListener('click', () => deleteByDealerCode().catch((error) => toast(error.message, 'error')));
    $('#scanModificationHistoryRefreshBtn')?.addEventListener('click', () => loadScanModificationHistory().catch((error) => toast(error.message, 'error')));
    $$('#scanModificationHistoryFilters input, #scanModificationHistoryFilters select').forEach((field) => {
      field.addEventListener('change', () => loadScanModificationHistory().catch((error) => toast(error.message, 'error')));
    });
    $('#scanModificationHistoryRows')?.addEventListener('click', async (event) => {
      const button = event.target.closest('.restore-audited-scan');
      if (!button || !button.dataset.scanId) return;
      if (!(await confirmDeleteAction('Restore this deleted scan?'))) return;
      const details = lastDeleteDetails();
      await api(`/api/inventory/${encodeURIComponent(button.dataset.scanId)}/restore`, { method: 'POST', body: details });
      toast('Scan restored');
      await loadScanModificationHistory();
      await refreshAfterDelete();
    });
    $('#cancelDeleteButton')?.addEventListener('click', () => closeDeleteModal(false));
    $('#confirmDeleteButton')?.addEventListener('click', () => closeDeleteModal(true));
    $('#deleteModal')?.addEventListener('click', (event) => {
      if (event.target.id === 'deleteModal') closeDeleteModal(false);
    });
    const reportFiltersForm = $('#reportFilters');
    reportFiltersForm?.addEventListener('submit', (event) => {
      event.preventDefault();
      loadReport().catch((error) => toast(error.message, 'error'));
    });
    reportFiltersForm?.addEventListener('input', (event) => {
      const field = event.target;
      if (!field || field.disabled) return;
      if (field.type === 'checkbox' || field.type === 'radio' || field.type === 'button' || field.type === 'submit' || field.type === 'reset' || field.type === 'file') return;
      if (!field.name || field.name === 'reportTableSearch') return;
      if (activeReportType() === 'local-parts') state.localPartsReportPage = 1;
      scheduleReportLoad(field.type === 'date' || field.type === 'datetime-local' ? 220 : 450);
    });
    reportFiltersForm?.addEventListener('change', (event) => {
      const field = event.target;
      if (!field || field.disabled) return;
      if (field.type === 'submit' || field.type === 'button' || field.type === 'reset') return;
      const fieldName = String(field.name || '').trim();
      if (!fieldName) return;
      if (activeReportType() === 'local-parts') state.localPartsReportPage = 1;
      if (fieldName === 'productGroup') refreshReportSubGroupOptions();
      if (fieldName === 'showScannedPartsOnly' && field.checked) {
        const opposite = $('[name="showFullMasterWithZeroScan"]', reportFiltersForm);
        if (opposite) opposite.checked = false;
      }
      if (fieldName === 'showFullMasterWithZeroScan' && field.checked) {
        const opposite = $('[name="showScannedPartsOnly"]', reportFiltersForm);
        if (opposite) opposite.checked = false;
      }
      if (fieldName === 'dealerCode') {
        const params = reportParams();
        if (!params.dealerCode) {
          cancelScheduledReportLoad();
          resetReportPreview('Select dealer code first to load report automatically.');
          return;
        }
        syncScanDealerScope(params.dealerCode, field);
        scheduleReportLoad(220, 'Loading report...');
        return;
      }
      if (!reportParams().dealerCode && !syncReportDealerSelection()) {
        cancelScheduledReportLoad();
        resetReportPreview('Select dealer code first to load report automatically.');
        return;
      }
      scheduleReportLoad(field.type === 'date' || field.type === 'datetime-local' ? 220 : 350, 'Loading report...');
    });
    $('#reportTypeSelect').addEventListener('change', (event) => {
      setReportTab(event.target.value);
      state.reportCache.clear();
      updateReportButtons();
      scheduleReportLoad(220, 'Loading report...', { autoDownloadExcel: true });
    });
    $('#reportShow').addEventListener('click', () => loadReport().catch((error) => toast(error.message, 'error')));
    $('#reportRefresh')?.addEventListener('click', () => loadReport({ forceRefresh: true }).catch((error) => toast(error.message, 'error')));
    $('#reportFilterSettingsOpen')?.addEventListener('click', openReportFilterSettings);
    $('#reportResultSettingsOpen')?.addEventListener('click', openReportFilterSettings);
    $('#reportColumnSettingsOpen')?.addEventListener('click', openReportFilterSettings);
    $('#reportFilterSettingsClose')?.addEventListener('click', closeReportFilterSettings);
    $('#reportFilterSettingsModal')?.addEventListener('click', (event) => {
      if (event.target.id === 'reportFilterSettingsModal') closeReportFilterSettings();
    });
    $('#reportColumnSettingsAll')?.addEventListener('click', () => {
      $$('#reportColumnSettingsList input[type="checkbox"]').forEach((box) => {
        box.checked = true;
      });
    });
    $('#reportColumnSettingsDefault')?.addEventListener('click', () => {
      saveReportColumnSettings(activeReportType(), null);
      renderReportColumnSettingsList();
      rerenderCurrentReportTable();
      toast('Report columns reset');
    });
    $('#reportColumnSettingsSave')?.addEventListener('click', () => {
      if (!saveVisibleReportColumnsFromSettings()) return;
      closeReportFilterSettings();
      toast('Report columns saved');
    });
    $('#reportColumnSettingsList')?.addEventListener('change', () => {
      if (!saveVisibleReportColumnsFromSettings()) {
        renderReportColumnSettingsList();
      }
    });
    $('#reportFilterSettingsDefault')?.addEventListener('click', () => {
      const defaults = REPORT_FILTER_DEFAULTS_BY_TYPE[activeReportType()] || REPORT_FILTER_DEFAULTS;
      $$('#reportFilterSettingsList input[type="checkbox"]').forEach((box) => {
        box.checked = defaults.includes(box.value);
      });
    });
    $('#reportFilterSettingsSave')?.addEventListener('click', async () => {
      const selected = $$('#reportFilterSettingsList input[type="checkbox"]:checked').map((box) => box.value);
      try {
        if (!saveVisibleReportColumnsFromSettings()) return;
        await saveReportFilterSettings(selected);
        closeReportFilterSettings();
        resetReportPreview('Report filters updated. Changes will load automatically.');
        scheduleReportLoad(220, 'Loading report...');
      } catch (error) {
        toast(error.message, 'error');
      }
    });
    $('#reportReset')?.addEventListener('click', () => {
      cancelScheduledReportLoad();
      if (state.reportAbortController) state.reportAbortController.abort();
      $('#reportFilters').reset();
      applyReportScanModeDefaults();
      resetReportPreview('Select filters to load report automatically.');
    });
    $('#reportTableSearch')?.addEventListener('input', () => {
      clearTimeout(state.reportSearchTimer);
      state.reportSearchTimer = setTimeout(() => {
        if (state.reportTableRows.length || state.reportTableColumns.length) {
          renderReportTable(state.reportTableColumns, state.reportTableRows, state.reportTableTotalRows, state.reportTableGrandTotal, activeReportType());
        }
      }, 500);
    });
    $('#reportRows')?.addEventListener('click', async (event) => {
      const transactionButton = event.target.closest('[data-part-transaction-history]');
      if (transactionButton && activeReportType() === 'partwise-inventory-audit') {
        const row = state.reportTableRows.find(item => item.partNumber === transactionButton.dataset.partTransactionHistory);
        if (!row) return;
        setText('partTransactionHistoryTitle', `Transaction History — ${row.partNumber}`);
        $('#partTransactionHistoryRows').innerHTML = (row.transactions || []).map(item => `<tr>
          <td>${escapeHtml(item.transactionDate)} ${escapeHtml(item.transactionTime)}</td>
          <td>${escapeHtml(item.movement)}</td><td>${escapeHtml(item.quantity)}</td>
          <td>${escapeHtml(item.binLocation)}</td><td>${escapeHtml(item.transactionUserName || 'Not recorded')}</td>
          <td>${escapeHtml(item.scanSourceStamp)}</td><td><details><summary>Details</summary>
          <p>User ID: ${escapeHtml(item.transactionUserId || 'Not recorded')}</p>
          <p>Transaction ID: ${escapeHtml(item.transactionId)}</p>${item.reason ? `<p>${escapeHtml(item.reason)}</p>` : ''}</details></td></tr>`).join('');
        $('#partTransactionHistoryModal').classList.remove('hidden');
        $('#partTransactionHistoryClose').focus();
        return;
      }
      const countButton = event.target.closest('[data-record-audit-count]');
      if (countButton && activeReportType() === 'partwise-inventory-audit') {
        const row = state.reportTableRows.find(item => item.partNumber === countButton.dataset.recordAuditCount);
        if (!row) return;
        const binLocation = window.prompt(`Bin location for verified count of ${row.partNumber}:`);
        if (!binLocation?.trim()) return;
        const quantityText = window.prompt(`Enter the physically verified quantity in bin ${binLocation.trim()}. This saves an audit count without adding inventory:`);
        if (quantityText === null) return;
        const quantity = Number(quantityText.trim());
        if (!quantityText.trim() || !Number.isFinite(quantity) || quantity < 0) { toast('Enter a valid non-negative quantity.', 'error'); return; }
        const prior = (row.auditCountBins || []).find(bin => bin.binLocation === binLocation.trim().toUpperCase());
        const reason = prior ? window.prompt('Reason for this count correction:') : '';
        if (prior && !reason?.trim()) return;
        try {
          countButton.disabled = true;
          await api('/api/scans/audit-count', { method: 'POST', body: {
            dealerCode: reportParams().dealerCode, auditId: row.auditId || reportParams().auditId,
            partNumber: row.partNumber, binLocation: binLocation.trim(), quantity,
            captureMode: 'SNAPSHOT', reason: reason || ''
          } });
          await loadReport({ forceRefresh: true });
          toast('Verified audit count saved.', 'success');
        } catch (error) { toast(error.message || 'Audit count could not be saved.', 'error'); }
        finally { countButton.disabled = false; }
        return;
      }
      if (activeReportType() !== 'new-part-identification') return;
      const historyButton = event.target.closest('[data-new-part-history]');
      const verifyButton = event.target.closest('[data-new-part-verify]');
      if (historyButton) {
        try {
          const url = new URL(reportPath(), window.location.origin);
          url.searchParams.set('historyPart', historyButton.dataset.newPartHistory);
          const data = await api(url.pathname + url.search);
          const panel = $('#newPartHistoryPanel');
          if (!panel) return;
          setText('newPartHistoryTitle', data.title || 'Entry History');
          $('#newPartHistoryHead').innerHTML = `<tr>${(data.columns || []).map(column => `<th>${escapeHtml(column.header)}</th>`).join('')}</tr>`;
          $('#newPartHistoryRows').innerHTML = (data.rows || []).map(row => `<tr>${(data.columns || []).map(column => `<td>${escapeHtml(row[column.key] ?? '')}</td>`).join('')}</tr>`).join('') || '<tr><td>No entries found.</td></tr>';
          $('#newPartVerificationHistory').innerHTML = `<h4>Verification History</h4>${(data.verificationHistory || []).length ? `<ul>${data.verificationHistory.map(item => `<li>${escapeHtml(item.decision)} · ${escapeHtml(item.dateTime)} · ${escapeHtml(item.username || item.userId || 'Unknown user')} · ${escapeHtml(item.reason)}</li>`).join('')}</ul>` : '<p>No verification decisions recorded.</p>'}`;
          panel.hidden = false;
          panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } catch (error) { toast(error.message || 'Could not load entry history.', 'error'); }
      }
      if (verifyButton) {
        const reason = window.prompt(`Reason to ${verifyButton.dataset.decision === 'CONFIRMED' ? 'confirm' : 'reject'} ${verifyButton.dataset.newPartVerify}:`);
        if (!reason?.trim()) return;
        try {
          await api('/api/reports/new-part-identification/verify', { method: 'POST', body: {
            dealerCode: reportParams().dealerCode, partNumber: verifyButton.dataset.newPartVerify,
            decision: verifyButton.dataset.decision, reason: reason.trim()
          } });
          await loadReport({ forceRefresh: true });
          toast('Verification decision saved.', 'success');
        } catch (error) { toast(error.message || 'Could not save verification.', 'error'); }
      }
    });
    $('#newPartHistoryClose')?.addEventListener('click', () => { $('#newPartHistoryPanel').hidden = true; });
    $('#partTransactionHistoryClose')?.addEventListener('click', () => $('#partTransactionHistoryModal').classList.add('hidden'));
    $('#partTransactionHistoryModal')?.addEventListener('click', event => {
      if (event.target.id === 'partTransactionHistoryModal') event.currentTarget.classList.add('hidden');
    });
    $('#reportExcel').addEventListener('click', () => {
      downloadActiveReportExcel().catch((error) => toast(error.message, 'error'));
    });
    $('#downloadCompleteAuditPackBtn')?.addEventListener('click', () => openAuditPackModal());
    $('#reportPdf')?.addEventListener('click', () => downloadGet(reportPath('pdf'), reportDownloadName('pdf')).catch((error) => toast(error.message, 'error')));
    $('#reportPrint')?.addEventListener('click', () => {
      if (!state.reportLoaded) return;
      window.print();
    });
    $('#localPartsReportPrev')?.addEventListener('click', () => {
      if (state.localPartsReportPage <= 1) return;
      state.localPartsReportPage -= 1;
      loadReport({ forceRefresh: true }).catch((error) => toast(error.message, 'error'));
    });
    $('#localPartsReportNext')?.addEventListener('click', () => {
      if (state.localPartsReportPage >= state.localPartsReportTotalPages) return;
      state.localPartsReportPage += 1;
      loadReport({ forceRefresh: true }).catch((error) => toast(error.message, 'error'));
    });
    $('#partsRefreshTemplateCsv')?.addEventListener('click', () => downloadGet(partsRefreshTemplatePath(), 'Parts_Inventory_Refresh_Template.csv').catch((error) => toast(error.message, 'error')));
    $('#reportEmail')?.addEventListener('click', async () => {
      const to = window.prompt('To');
      if (!to) return;
      const cc = window.prompt('CC (optional)', '') || '';
      const subject = window.prompt('Subject', `Daksh Inventory - ${REPORT_TITLES[activeReportType()]}`) || `Daksh Inventory - ${REPORT_TITLES[activeReportType()]}`;
      const message = window.prompt('Message', 'Please find the attached report.') || 'Please find the attached report.';
      const attachmentType = window.prompt('Attachment Type: Excel / PDF / Both', 'Excel') || 'Excel';
      try {
        const data = await api(`/api/reports/${activeReportType()}/email`, {
          method: 'POST',
          body: {
            to,
            cc,
            subject,
            message,
            attachmentType,
            filters: formObject($('#reportFilters'))
          }
        });
        toast(data.message || 'Report email sent');
      } catch (error) {
        toast(error.message, 'error');
      }
    });
    $('#completeAuditPackClose')?.addEventListener('click', closeAuditPackModal);
    $('#completeAuditPackCancel')?.addEventListener('click', closeAuditPackModal);
    $('#completeAuditPackModal')?.addEventListener('click', (event) => {
      if (event.target.id === 'completeAuditPackModal') closeAuditPackModal();
    });
    $('#completeAuditPackSelectAll')?.addEventListener('click', () => {
      $$('#completeAuditPackReports input[type="checkbox"]').forEach((box) => {
        box.checked = true;
      });
      syncAuditPackSettingsFromDom();
    });
    $('#completeAuditPackUnselectAll')?.addEventListener('click', () => {
      $$('#completeAuditPackReports input[type="checkbox"]').forEach((box) => {
        box.checked = false;
      });
      syncAuditPackSettingsFromDom();
    });
    $('#completeAuditPackSearch')?.addEventListener('input', (event) => {
      renderAuditPackModal(event.target.value);
    });
    $('#completeAuditPackReports')?.addEventListener('change', syncAuditPackSettingsFromDom);
    $('#completeAuditPackExtras')?.addEventListener('change', syncAuditPackSettingsFromDom);
    $('#completeAuditPackGenerate')?.addEventListener('click', () => {
      generateAuditPack().catch((error) => {
        if (error && error.name === 'AbortError') return;
        toast(error.message, 'error');
      });
    });
    $('#completeAuditPackProgressClose')?.addEventListener('click', cancelAuditPackGeneration);
    $('#completeAuditPackProgressAction')?.addEventListener('click', () => {
      if (state.auditPackInProgress) cancelAuditPackGeneration();
      else closeAuditPackProgress();
    });
    $('#completeAuditPackProgressModal')?.addEventListener('click', (event) => {
      if (event.target.id === 'completeAuditPackProgressModal') {
        if (state.auditPackInProgress) cancelAuditPackGeneration();
        else closeAuditPackProgress();
      }
    });
    updateReportButtons();

    $('#reconFilters').addEventListener('submit', (event) => {
      event.preventDefault();
      state.reconDashboardDrilldown = '';
      loadReconciliation().catch((error) => toast(error.message, 'error'));
    });
    $$('.recon-tab').forEach((button) => button.addEventListener('click', () => activateReconciliationTab(button.dataset.reconTab)));
    $('#dealerStockDealer')?.addEventListener('change', (event) => {
      syncReconDealer(event.target.value);
      loadDealerStockPreview().catch((error) => toast(error.message, 'error'));
    });
    $('#reconDealer')?.addEventListener('change', (event) => {
      state.reconDashboardDrilldown = '';
      syncReconDealer(event.target.value);
      loadDealerStockPreview().catch((error) => toast(error.message, 'error'));
    });
    const validateAndTransferDealerStock = async (form) => {
      if (state.dealerStockTransferring || state.dealerStockConfirming) return;
      state.dealerStockTransferring = true;
      renderDealerStockReview();
      try {
        const result = await uploadDealerStock(form);
        if (result) await confirmDealerStockReview(false);
      } finally {
        state.dealerStockTransferring = false;
        renderDealerStockReview();
      }
    };
    $('#dealerStockUploadForm')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        await validateAndTransferDealerStock(event.currentTarget);
      } catch (error) {
        const message = $('#dealerStockUploadMessage');
        renderDealerStockErrors(error.data?.errorRows || [], error.data?.skippedCount || 0, error.data?.errorRowsTruncated);
        if (message) {
          message.className = 'form-message error';
          message.textContent = error.message;
        }
        toast(error.message, 'error');
      }
    });
    $('#dealerStockUploadForm [name="file"]')?.addEventListener('change', () => {
      state.dealerStockReview = null;
      renderDealerStockReview();
    });
    $('#stockReviewRows')?.addEventListener('click', (event) => {
      const edit = event.target.closest('[data-stock-edit]');
      if (!edit) return;
      const rowNumber = Number(edit.dataset.stockEdit);
      const input = Array.from($('#stockReviewRows').querySelectorAll('[data-stock-field="partNumber"]'))
        .find(field => Number(field.dataset.stockRow) === rowNumber);
      if (!input) return;
      input.focus();
      input.select();
    });
    $('#stockReviewRows')?.addEventListener('focusin', (event) => {
      const input = event.target;
      if (input.dataset.stockField !== 'partNumber') return;
      state.stockReviewPartSearch?.destroy();
      const dealerCode = state.dealerStockReview?.dealerCode;
      state.stockReviewPartSearch = window.SmartPartSearch.bind(input, {
        getScope: () => `${state.token || ''}|${state.dealerStockReview?.dealerCode || ''}`,
        isEnabled: () => Boolean(state.token && dealerCode && state.dealerStockReview?.dealerCode === dealerCode),
        fetchSuggestions: (q, options) => api(`/api/parts/suggestions?${new URLSearchParams({ q, dealerCode, limit: '10' })}`, { ...options, timeoutMs: 5000 }),
        widthMode: 'wide', maxWidth: 560, displayPrice: false,
        onSelect: () => input.dispatchEvent(new Event('change', { bubbles: true }))
      });
      state.stockReviewPartSearch.search();
    });
    $('#stockReviewRows')?.addEventListener('change', (event) => {
      const review = state.dealerStockReview;
      if (!review) return;
      const selectedRow = event.target.dataset.stockSelect;
      if (selectedRow) {
        const rowNumber = Number(selectedRow);
        const row = review.rows.find(item => item.rowNumber === rowNumber);
        if (row?.status === 'VALID') {
          if (event.target.checked) review.excluded.delete(rowNumber);
          else review.excluded.add(rowNumber);
        } else if (event.target.checked) review.selectedExceptions.add(rowNumber);
        else review.selectedExceptions.delete(rowNumber);
        if (review.rowValidation?.[rowNumber]) review.rowValidation[rowNumber].isSelected = Boolean(event.target.checked);
        renderDealerStockReview();
        return;
      }
      const rowNumber = Number(event.target.dataset.stockRow);
      const field = event.target.dataset.stockField;
      if (!rowNumber || !['dealerCode', 'partNumber', 'dmsStock'].includes(field)) return;
      const row = review.rows.find(item => item.rowNumber === rowNumber);
      if (!row || String(row[field] ?? '') === event.target.value) return;
      review.corrections[rowNumber] = { ...(review.corrections[rowNumber] || {}), [field]: event.target.value };
      review.selectedExceptions.delete(rowNumber);
      review.rowValidation ||= {};
      review.rowValidation[rowNumber] = { isEdited: true, isSelected: false, validationStatus: 'PENDING', isValidated: false, validationError: '' };
      review.excluded.add(rowNumber);
      row[field] = event.target.value; row.status = 'PENDING'; row.reason = 'Correction requires revalidation';
      if (field === 'partNumber') row.partDescription = '';
      renderDealerStockReview();
      if (field === 'partNumber' || (field === 'dealerCode' && cleanDealerCode(row.dealerCode) === review.dealerCode)) validateDealerStockPart(review, rowNumber);
    });
    $('#stockReviewSelectAll')?.addEventListener('change', (event) => {
      const review = state.dealerStockReview;
      if (!review) return;
      const query = clean($('#stockReviewSearch')?.value).toUpperCase();
      const filter = $('#stockReviewFilter')?.value || 'ALL';
      review.rows.filter(row => !review.committed.has(row.rowNumber) && (filter === 'ALL' || row.status === filter) && (!query || `${row.partNumber} ${row.partDescription}`.toUpperCase().includes(query))).forEach(row => {
        if (row.status === 'VALID') {
          if (event.target.checked) review.excluded.delete(row.rowNumber);
          else review.excluded.add(row.rowNumber);
        } else if (event.target.checked) review.selectedExceptions.add(row.rowNumber);
        else review.selectedExceptions.delete(row.rowNumber);
      });
      renderDealerStockReview();
    });
    $('#stockReviewFilter')?.addEventListener('change', () => { if (state.dealerStockReview) state.dealerStockReview.page = 1; renderDealerStockReview(); });
    $('#stockReviewSearch')?.addEventListener('input', () => { if (state.dealerStockReview) state.dealerStockReview.page = 1; renderDealerStockReview(); });
    $('#stockReviewPrev')?.addEventListener('click', () => { state.dealerStockReview.page -= 1; renderDealerStockReview(); });
    $('#stockReviewNext')?.addEventListener('click', () => { state.dealerStockReview.page += 1; renderDealerStockReview(); });
    $('#stockReviewRevalidate')?.addEventListener('click', () => validateAndTransferDealerStock($('#dealerStockUploadForm')).catch(error => toast(error.message, 'error')));
    $('#stockReviewUseDealer')?.addEventListener('click', async () => {
      const review = state.dealerStockReview;
      if (!review || review.dealerCode !== activeReconDealer()) return;
      const rowsToCorrect = review.rows.filter(row => !review.committed.has(row.rowNumber) && cleanDealerCode(row.dealerCode) !== review.dealerCode && (!review.selectedExceptions.size || review.selectedExceptions.has(row.rowNumber)));
      rowsToCorrect.forEach(row => {
        review.corrections[row.rowNumber] = { ...(review.corrections[row.rowNumber] || {}), dealerCode: review.dealerCode };
        review.excluded.add(row.rowNumber);
        row.dealerCode = review.dealerCode;
        row.status = 'PENDING';
        row.reason = 'Dealer correction requires revalidation';
      });
      renderDealerStockReview();
      if (rowsToCorrect.length) {
        try { await uploadDealerStock($('#dealerStockUploadForm')); }
        catch (error) { toast(error.message, 'error'); }
      }
    });
    $('#stockReviewExport')?.addEventListener('click', () => {
      const review = state.dealerStockReview;
      if (!review) return;
      const rows = review.rows.filter(row => row.status !== 'VALID' && row.status !== 'EXCLUDED');
      downloadPost(`/api/reconciliation/stock-review-exceptions?dealerCode=${encodeURIComponent(review.dealerCode)}`,
        { rows }, `${review.dealerCode}_DMS_Upload_Exceptions.xlsx`).catch(error => toast(error.message, 'error'));
    });
    const confirmDealerStockReview = async (requireConfirmation = true) => {
      const review = state.dealerStockReview;
      if (!review || review.dealerCode !== activeReconDealer() || state.dealerStockConfirming || $('#dealerStockUploadForm')?.dataset.uploading === 'true') return;
      const selected = review.rows.filter(row => row.status === 'VALID' && !review.excluded.has(row.rowNumber) && !review.committed.has(row.rowNumber));
      const quantity = selected.reduce((sum, row) => sum + Number(row.dmsStock || 0), 0);
      const dlcValue = selected.reduce((sum, row) => sum + Number(row.dmsStock || 0) * Number(row.dlc || 0), 0);
      const mrpValue = selected.reduce((sum, row) => sum + Number(row.dmsStock || 0) * Number(row.mrp || 0), 0);
      if (!selected.length || (requireConfirmation && !window.confirm(`Confirm DMS stock UPDATE for ${review.dealerCode} / ${review.file.name}?\nExcel rows: ${review.rows.length}; valid: ${review.rows.filter(row => row.status === 'VALID').length}; wrong: ${review.rows.filter(row => row.status === 'WRONG_PART').length}; missing price: ${review.rows.filter(row => row.status === 'MISSING_PRICE').length}.\nSelected: ${selected.length} rows, ${quantity} units. DLC ₹ ${money2(dlcValue)}; MRP ₹ ${money2(mrpValue)}.\nMatching part quantities will be replaced. Other dealer and audit records remain unchanged.`))) return;
      state.dealerStockConfirming = true;
      renderDealerStockReview();
      try {
        const body = new FormData($('#dealerStockUploadForm'));
        body.set('confirmed', 'true');
        body.set('corrections', JSON.stringify(review.corrections));
        body.set('selectedRows', JSON.stringify(selected.map(row => row.rowNumber)));
        const data = await api(`/api/reconciliation/upload-stock?dealerCode=${encodeURIComponent(review.dealerCode)}`, { method: 'POST', body });
        renderDealerStockPreview(data.preview || [], data.summary?.partLineCount || 0, data.summary || {});
        // The editable review grid remains the single correction surface.
        // Its row status contains every skipped-row reason.
        renderDealerStockErrors([]);
        $('#dealerStockUploadMessage').textContent = data.message || 'Validated dealer stock uploaded.';
        $('#dealerStockUploadMessage').className = 'form-message success';
        selected.forEach(row => review.committed.add(row.rowNumber));
        renderDealerStockReview();
        state.dashboardLoaded = false;
        state.reportCache.clear();
        if ($('#dashboard')?.classList.contains('active')) loadDashboard({ force: true }).catch((error) => console.warn('[DASHBOARD] dealer stock refresh failed', error));
        loadReconciliation({ silent: true }).catch(() => undefined);
      } catch (error) {
        toast(error.message, 'error');
      } finally { state.dealerStockConfirming = false; renderDealerStockReview(); }
    };
    $('#stockReviewConfirm')?.addEventListener('click', () => confirmDealerStockReview());
    $('#dealerStockTemplateDownloadBtn')?.addEventListener('click', () => downloadGet('/api/reconciliation/dealer-stock-template', 'Daksh_Dealer_Stock_Upload_Template.xlsx').catch((error) => toast(error.message, 'error')));
    $('#stockUploadHistoryBtn')?.addEventListener('click', async () => {
      const dealerCode = activeReconDealer();
      if (!dealerCode) return toast('Select Dealer Code first', 'error');
      try {
        const data = await api(`/api/reconciliation/stock-upload-history?dealerCode=${encodeURIComponent(dealerCode)}`);
        if (activeReconDealer() !== dealerCode) return;
        const panel = $('#stockUploadHistory');
        panel.hidden = false;
        panel.innerHTML = `<div class="stock-error-title">DMS upload history for ${escapeHtml(dealerCode)} / ${escapeHtml(data.auditId)} (latest 100 batches)</div><div class="table-wrap compact-error-table"><table><thead><tr><th>Uploaded</th><th>File</th><th>User</th><th>Rows</th><th>Updated</th><th>Batch</th></tr></thead><tbody>${(data.uploads || []).map(row => `<tr><td>${escapeHtml(row.timestamp || '')}</td><td>${escapeHtml(row.fileName)}</td><td>${escapeHtml(row.uploadedBy)}</td><td>${escapeHtml(row.acceptedRows)}</td><td>${escapeHtml(row.replacedRows)}</td><td>${escapeHtml(row.batchId)}</td></tr>`).join('') || '<tr><td colspan="6">No confirmed DMS uploads recorded for this audit.</td></tr>'}</tbody></table></div>`;
      } catch (error) { toast(error.message, 'error'); }
    });
    $('#reconDeleteStockBtn')?.addEventListener('click', () => deleteDealerStock().catch((error) => toast(error.message, 'error')));
    $('#reconReprocessBtn')?.addEventListener('click', () => reprocessReconciliation().catch((error) => toast(error.message, 'error')));
    $('#reconReset')?.addEventListener('click', () => {
      state.reconDashboardDrilldown = '';
      $('#reconFilters').reset();
      loadReconciliation().catch((error) => toast(error.message, 'error'));
    });
    $('#reconExcel').addEventListener('click', () => downloadGet(`/api/reconciliation/report?${reconciliationExportQuery('excel')}`, 'Daksh_Reconciliation.xlsx').catch((error) => toast(error.message, 'error')));
    $('#reconPdf').addEventListener('click', () => downloadGet(`/api/reconciliation/report?${reconciliationExportQuery('pdf')}`, 'Daksh_Reconciliation.pdf').catch((error) => toast(error.message, 'error')));
    $('#reconPrevPage')?.addEventListener('click', () => {
      state.reconPage = Math.max(1, (state.reconPage || 1) - 1);
      renderReconciliationRows();
    });
    $('#reconNextPage')?.addEventListener('click', () => {
      state.reconPage += 1;
      renderReconciliationRows();
    });

    $('#auditPriceDealerSelect')?.addEventListener('change', () => {
      setAuditPriceRefreshMessage();
      updateAuditPriceRefreshUi();
    });
    $('#auditPriceRefreshForm')?.addEventListener('submit', (event) => {
      event.preventDefault();
      refreshAuditPricesFromMaster();
    });
    $('#partEntryForm')?.addEventListener('submit', submitPartEntry);
    $('#cancelPartEditBtn')?.addEventListener('click', () => { $('#partEntryForm').reset(); setPartEntryMode('add'); });
    $('#addPartTopBtn')?.addEventListener('click', () => setPartEntryMode('add'));
    $('#editPartTopBtn')?.addEventListener('click', () => {
      const selected = Array.from(state.partMasterSelected);
      if (selected.length !== 1) return toast('Select exactly one part in the Part List to edit.', 'error');
      editPartEntry(selected[0]);
    });
    $('#refreshPartPricesTopBtn')?.addEventListener('click', () => $('#auditPriceRefreshCard')?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
    $('#refreshPriceTemplateBtn')?.addEventListener('click', () => downloadGet('/api/master-catalogue/template', 'Part_Master_Catalogue_Template.xlsx').catch((error) => toast(error.message, 'error')));
    $('#auditPriceRefreshForm')?.addEventListener('change', (event) => {
      if (event.target.name === 'priceSource') $('#auditPriceUploadSource').hidden = event.target.value !== 'upload';
      updateAuditPriceRefreshUi();
    });
    $('#partSelectAll')?.addEventListener('change', (event) => {
      state.masterSearchRows.forEach((part) => {
        const code = String(part.partNumber || part.partNo || '');
        if (event.target.checked) state.partMasterSelected.add(code); else state.partMasterSelected.delete(code);
      });
      loadParts(state.masterSearch.page || 1).catch((error) => toast(error.message, 'error'));
    });
    $('#partMasterRows')?.addEventListener('change', (event) => {
      if (!event.target.matches('.part-row-select')) return;
      const code = event.target.dataset.partNumber;
      if (event.target.checked) state.partMasterSelected.add(code); else state.partMasterSelected.delete(code);
    });
    $('#partMasterRows')?.addEventListener('click', (event) => {
      const edit = event.target.closest('.part-row-edit');
      const remove = event.target.closest('.part-row-delete');
      if (edit) editPartEntry(edit.dataset.partNumber);
      if (remove) deletePartEntry(remove.dataset.partNumber);
    });
    $('#partPageSize')?.addEventListener('change', (event) => { state.masterSearch.limit = Number(event.target.value) || 10; loadParts(1).catch((error) => toast(error.message, 'error')); });
    $('#partPageButtons')?.addEventListener('click', (event) => { const button = event.target.closest('[data-page]'); if (button) loadParts(Number(button.dataset.page)).catch((error) => toast(error.message, 'error')); });
    $$('.part-sort').forEach((button) => button.addEventListener('click', () => {
      const key = button.dataset.sort;
      state.masterSearch.direction = state.masterSearch.sort === key && state.masterSearch.direction === 'asc' ? 'desc' : 'asc';
      state.masterSearch.sort = key;
      loadParts(1).catch((error) => toast(error.message, 'error'));
    }));
    $('#partUploadForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        const submitter = event.submitter;
        const mode = String(submitter?.dataset?.catalogueUploadMode || 'add-missing');
        const confirmMessage = mode === 'price-only'
          ? 'Update only latest MRP and DLC for existing part master records? Missing parts in the file will be skipped. Saved audit prices stay unchanged until you use Refresh Audit Prices.'
          : mode === 'moq-only'
            ? 'Update only MOQ for existing Part Master records? Missing parts in the file will be skipped. Prices, scans and audit history will not change.'
            : 'Upload only part master records that are missing? Existing part master records will not be changed.';
        if (!window.confirm(confirmMessage)) return;
        const uploadId = createCatalogueUploadSessionId();
        const formData = new FormData(event.currentTarget);
        formData.set('uploadId', uploadId);
        formData.set('mode', mode);
        state.catalogueUploadSessionId = uploadId;
        setCatalogueUploadBusy(true, {
          uploadId,
          stage: 'received',
          percent: 0,
          message: 'Sending file to server...'
        });
        const data = await api('/api/master-catalogue/upload', { method: 'POST', body: formData });
        setCatalogueUploadBusy(false);
        const action = mode === 'price-only' ? 'price-update' : (mode === 'moq-only' ? 'moq-update' : 'missing-upload');
        updateCatalogueUploadStats(data, { action });
        loadMasterUploadHistory(1).catch(() => {});
        const fileRowsCount = Number(data.fileRowsCount || 0);
        const savedRowsCount = Number(data.savedRowsCount ?? data.importedRowsCount ?? 0);
        const duplicateRowsCount = Number(data.duplicateRowsCount ?? 0);
        const failedRowsCount = Number(data.failedRowsCount ?? 0);
        const skippedRowsCount = Number(data.modeSkippedRowsCount ?? ((data.skippedExistingRowsCount || 0) + (data.skippedMissingRowsCount || 0)));
        const accountedRowsCount = savedRowsCount + duplicateRowsCount + failedRowsCount + skippedRowsCount;
        const uploadMismatch = Boolean(data.accountingGapCount) || (fileRowsCount > 0 && accountedRowsCount !== fileRowsCount);
        const completedMessage = mode === 'price-only' ? 'MRP/DLC update completed' : (mode === 'moq-only' ? 'MOQ update completed' : 'Missing part upload completed');
        setCatalogueUploadProgress({
          ...data,
          stage: data.priceSyncWarning ? 'price-sync-warning' : 'completed',
          percent: data.priceSyncWarning ? 99 : 100,
          message: data.priceSyncWarning ? `${completedMessage}; active audit price refresh needs attention` : (uploadMismatch ? `${completedMessage} with mismatch` : completedMessage)
        }, {
          visible: true,
          variant: data.priceSyncWarning || uploadMismatch ? 'warning' : 'success',
          text: catalogueUploadProgressText(data)
        });
        toast(data.priceSyncWarning
          ? `${completedMessage}. ${data.priceSyncWarning}`
          : uploadMismatch
            ? `${completedMessage} with mismatch. Download failed rows to check details.`
            : completedMessage, data.priceSyncWarning || uploadMismatch ? 'warning' : 'success');
        if (hasPartSearchFilter() || !$('#partMasterResultsCard')?.hidden) await loadParts(state.masterSearch.page || 1);
      } catch (error) {
        setCatalogueUploadBusy(false);
        if (error.data) updateCatalogueUploadStats(error.data);
        setCatalogueUploadProgress({
          stage: 'error',
          percent: 100,
          message: error.message || 'Upload failed'
        }, {
          visible: true,
          variant: 'error',
          text: error.message || 'Upload failed'
        });
        if (error.message) setCatalogueUploadMessage(error.message, 'error');
        toast(error.message, 'error');
      }
    });
    $('#uploadHistoryQuickLink')?.addEventListener('click', async (event) => {
      const uploadId = event.currentTarget.dataset.uploadId || state.masterUploadHistory.uploadId;
      const button = $('.master-tab[data-master-tab="partMasterUploadHistoryTab"]');
      button?.click();
      try {
        await loadMasterUploadHistory(1);
        const status = Number(state.catalogueUploadProgress.skippedExistingRowsCount || state.catalogueUploadProgress.skippedRowsCount || 0) ? 'SKIPPED' : '';
        await openMasterUploadRows(uploadId, status, 1);
      } catch (error) { toast(error.message || 'Could not load upload history', 'error'); }
    });
    $('#refreshMasterUploadHistoryBtn')?.addEventListener('click', () => loadMasterUploadHistory(1).catch((error) => toast(error.message, 'error')));
    $('#masterUploadHistorySearchForm')?.addEventListener('submit', (event) => {
      event.preventDefault();
      state.masterUploadHistory.batchSearch = $('#masterUploadHistorySearch').value.trim();
      state.masterUploadHistory.from = $('#masterUploadHistoryFrom').value;
      state.masterUploadHistory.to = $('#masterUploadHistoryTo').value;
      state.masterUploadHistory.batchStatus = $('#masterUploadHistoryStatus').value;
      loadMasterUploadHistory(1).catch((error) => toast(error.message, 'error'));
    });
    $('#masterUploadHistoryList')?.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-upload-id]');
      if (!button) return;
      try { await openMasterUploadRows(button.dataset.uploadId, button.dataset.uploadStatus || '', 1); }
      catch (error) { toast(error.message || 'Could not load upload rows', 'error'); }
    });
    $('.master-upload-status-tabs')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-upload-row-status]');
      if (button) openMasterUploadRows(state.masterUploadHistory.uploadId, button.dataset.uploadRowStatus || '', 1).catch((error) => toast(error.message, 'error'));
    });
    $('#masterUploadRowSearchForm')?.addEventListener('submit', (event) => {
      event.preventDefault();
      state.masterUploadHistory.search = $('#masterUploadRowSearch').value.trim();
      openMasterUploadRows(state.masterUploadHistory.uploadId, state.masterUploadHistory.status, 1).catch((error) => toast(error.message, 'error'));
    });
    $('#masterUploadRowsPrevBtn')?.addEventListener('click', () => openMasterUploadRows(state.masterUploadHistory.uploadId, state.masterUploadHistory.status, state.masterUploadHistory.page - 1).catch((error) => toast(error.message, 'error')));
    $('#masterUploadRowsNextBtn')?.addEventListener('click', () => openMasterUploadRows(state.masterUploadHistory.uploadId, state.masterUploadHistory.status, state.masterUploadHistory.page + 1).catch((error) => toast(error.message, 'error')));
    $('#masterUploadHistoryPrevBtn')?.addEventListener('click', () => loadMasterUploadHistory(state.masterUploadHistory.batchesPage - 1).catch((error) => toast(error.message, 'error')));
    $('#masterUploadHistoryNextBtn')?.addEventListener('click', () => loadMasterUploadHistory(state.masterUploadHistory.batchesPage + 1).catch((error) => toast(error.message, 'error')));
    $('#downloadMasterUploadCompleteBtn')?.addEventListener('click', () => downloadMasterUploadRows('').catch((error) => toast(error.message, 'error')));
    $('#downloadMasterUploadStatusBtn')?.addEventListener('click', () => downloadMasterUploadRows(state.masterUploadHistory.status).catch((error) => toast(error.message, 'error')));
    $('#downloadMasterUploadCompleteCsvBtn')?.addEventListener('click', () => downloadMasterUploadRows('', false, 'csv').catch((error) => toast(error.message, 'error')));
    $('#downloadMasterUploadStatusCsvBtn')?.addEventListener('click', () => downloadMasterUploadRows(state.masterUploadHistory.status, false, 'csv').catch((error) => toast(error.message, 'error')));
    $('#downloadMasterUploadTemplateBtn')?.addEventListener('click', () => downloadMasterUploadRows('SKIPPED', true).catch((error) => toast(error.message, 'error')));
    $('#masterPriceHistorySearchForm')?.addEventListener('submit', (event) => {
      event.preventDefault();
      state.masterPriceHistory.search = $('#masterPriceHistorySearch').value.trim();
      state.masterPriceHistory.from = $('#masterPriceHistoryFrom').value;
      state.masterPriceHistory.to = $('#masterPriceHistoryTo').value;
      loadMasterPriceHistory(1).catch((error) => toast(error.message, 'error'));
    });
    $('#masterPriceHistoryPrevBtn')?.addEventListener('click', () => loadMasterPriceHistory(state.masterPriceHistory.page - 1).catch((error) => toast(error.message, 'error')));
    $('#masterPriceHistoryNextBtn')?.addEventListener('click', () => loadMasterPriceHistory(state.masterPriceHistory.page + 1).catch((error) => toast(error.message, 'error')));
    $('#downloadMasterPriceHistoryXlsxBtn')?.addEventListener('click', () => downloadMasterPriceHistory('xlsx').catch((error) => toast(error.message, 'error')));
    $('#downloadMasterPriceHistoryCsvBtn')?.addEventListener('click', () => downloadMasterPriceHistory('csv').catch((error) => toast(error.message, 'error')));
    $('#downloadCatalogueTemplateBtn')?.addEventListener('click', () => downloadGet('/api/master-catalogue/template', 'Part_Master_Catalogue_Template.xlsx').catch((error) => toast(error.message, 'error')));
    $('.master-tab[data-master-tab="partMasterUploadHistoryTab"]')?.addEventListener('click', () => {
      loadMasterUploadHistory(1).catch((error) => toast(error.message, 'error'));
      loadMasterPriceHistory(1).catch((error) => toast(error.message, 'error'));
    });
    $('#downloadCompletePartMasterBtn')?.addEventListener('click', downloadCompletePartMaster);
    $('#deleteCatalogueBtn')?.addEventListener('click', async () => {
      if (!window.confirm('This will permanently delete the current Part Master catalogue. Scan and audit data will not be deleted. Continue?')) return;
      try {
        setCatalogueUploadBusy(true, {
          stage: 'deleting-old-catalogue',
          percent: 0,
          message: 'Deleting old catalogue...'
        });
        const data = await api('/api/master-catalogue', { method: 'DELETE', body: {} });
        setCatalogueUploadBusy(false);
        updateCatalogueUploadStats({
          fileRowsCount: 0,
          totalRowsCount: 0,
          importedRowsCount: 0,
          savedRowsCount: 0,
          failedRowsCount: 0,
          duplicateRowsCount: 0,
          skippedRowsCount: 0,
          insertedRowsCount: 0,
          updatedRowsCount: 0,
          missingMandatoryFieldsCount: 0,
          deletedPriceHistoryRowsCount: data.deletedPriceHistoryRowsCount || 0,
          closedPriceHistoryRowsCount: data.closedPriceHistoryRowsCount || 0,
          currentMasterRecordCount: data.currentMasterRecordCount || 0,
          finalMasterRecordCount: data.currentMasterRecordCount || 0,
          masterCatalogueCount: data.currentMasterRecordCount || 0,
          deletedOldRowsCount: data.deletedOldRowsCount || 0,
          message: `Old catalogue deleted: ${data.deletedOldRowsCount || 0} rows`
        }, { action: 'delete' });
        setCatalogueUploadProgress({
          stage: 'deleted-old-catalogue',
          percent: 100,
          deletedOldRowsCount: data.deletedOldRowsCount || 0,
          deletedPriceHistoryRowsCount: data.deletedPriceHistoryRowsCount || 0,
          closedPriceHistoryRowsCount: data.closedPriceHistoryRowsCount || 0,
          currentMasterRecordCount: data.currentMasterRecordCount || 0,
          message: 'Old catalogue deleted'
        }, {
          visible: true,
          variant: 'warning',
          text: `Old catalogue removed: ${wholeNumber(data.deletedOldRowsCount || 0)} rows | Price history preserved: ${wholeNumber(data.closedPriceHistoryRowsCount || 0)} prior periods | Final Part Master Records: ${wholeNumber(data.currentMasterRecordCount || 0)}`
        });
        state.catalogueFailureDownloadId = '';
        if ($('#downloadCatalogueFailedRowsBtn')) $('#downloadCatalogueFailedRowsBtn').hidden = true;
        clearPartSearch('Old catalogue deleted. Scan and audit data was not deleted.');
        toast(`Old catalogue deleted: ${data.deletedOldRowsCount || 0} rows`);
      } catch (error) {
        setCatalogueUploadBusy(false);
        if (error.data) updateCatalogueUploadStats(error.data);
        setCatalogueUploadProgress({
          stage: 'error',
          percent: 100,
          message: error.message || 'Delete failed'
        }, {
          visible: true,
          variant: 'error',
          text: error.message || 'Delete failed'
        });
        setCatalogueUploadMessage(error.message || 'Delete failed', 'error');
        toast(error.message, 'error');
      }
    });
    $('#downloadCatalogueFailedRowsBtn')?.addEventListener('click', () => downloadCatalogueFailedRows().catch((error) => toast(error.message, 'error')));
    $('#deleteReuploadCatalogueBtn')?.addEventListener('click', async () => {
      const form = $('#partUploadForm');
      const fileInput = $('[name="file"]', form);
      if (!fileInput || !fileInput.files.length) return toast('Select new master file first', 'error');
      if (!window.confirm('This will delete the current Part Master catalogue completely, then upload the selected file. Scan and audit data will not be deleted. Continue?')) return;
      try {
        const uploadId = createCatalogueUploadSessionId();
        const formData = new FormData(form);
        formData.set('uploadId', uploadId);
        state.catalogueUploadSessionId = uploadId;
        setCatalogueUploadBusy(true, {
          uploadId,
          stage: 'deleting-old-catalogue',
          percent: 0,
          message: 'Deleting old catalogue...'
        });
        const data = await api('/api/master-catalogue/delete-and-reupload', { method: 'POST', body: formData });
        setCatalogueUploadBusy(false);
        updateCatalogueUploadStats(data, { action: 'delete-reupload' });
        loadMasterUploadHistory(1).catch(() => {});
        const uploadMismatch = Boolean(data.rowCountMismatch) || (Number(data.fileRowsCount || 0) > 0 && Number(data.savedRowsCount ?? data.importedRowsCount ?? 0) !== Number(data.fileRowsCount || 0));
        setCatalogueUploadProgress({
          ...data,
          stage: 'completed',
          message: uploadMismatch ? 'Delete and reupload completed with mismatch' : 'Delete and reupload completed'
        }, {
          visible: true,
          variant: uploadMismatch ? 'warning' : 'success',
          text: catalogueUploadProgressText(data)
        });
        toast([
          `Old catalogue deleted: ${data.deletedOldRowsCount || 0} rows`,
          `New catalogue uploaded: ${data.importedRowsCount || 0} rows`,
          uploadMismatch ? 'Upload completed with mismatch. Download failed rows to check missing parts.' : ''
        ].filter(Boolean).join(' | '), uploadMismatch ? 'warning' : 'success');
        if (hasPartSearchFilter() || !$('#partMasterResultsCard')?.hidden) await loadParts(state.masterSearch.page || 1);
      } catch (error) {
        setCatalogueUploadBusy(false);
        if (error.data) updateCatalogueUploadStats(error.data);
        setCatalogueUploadProgress({
          stage: 'error',
          percent: 100,
          message: error.message || 'Delete and reupload failed'
        }, {
          visible: true,
          variant: 'error',
          text: error.message || 'Delete and reupload failed'
        });
        if (error.message) setCatalogueUploadMessage(error.message, 'error');
        toast(error.message, 'error');
      }
    });
    let partSearchTimer;
    $('#partSearchForm').addEventListener('input', (event) => {
      if (!event.target.matches('input')) return;
      clearTimeout(partSearchTimer);
      partSearchTimer = setTimeout(() => loadParts(1).catch((error) => toast(error.message, 'error')), 300);
    });
    $('#partSearchForm').addEventListener('change', (event) => {
      if (!event.target.matches('select')) return;
      clearTimeout(partSearchTimer);
      loadParts(1).catch((error) => toast(error.message, 'error'));
    });
    $('#partSearchForm').addEventListener('submit', (event) => {
      event.preventDefault();
      clearTimeout(partSearchTimer);
      loadParts(1).catch((error) => toast(error.message, 'error'));
    });
    $('#partClearSearchBtn')?.addEventListener('click', () => {
      clearTimeout(partSearchTimer);
      $('#partSearchForm').reset();
      $('#partPageSize').value = '10'; state.masterSearch.limit = 10; clearPartSearch();
      $('#partMasterResultsCard').hidden = true;
      const menu = $('#partMasterSuggestMenu');
      if (menu) menu.style.display = 'none';
    });
    $('#partExportSearchBtn')?.addEventListener('click', exportPartSearchResults);
    $('#partMasterSearchInput')?.addEventListener('blur', () => {
      setTimeout(() => {
        const menu = $('#partMasterSuggestMenu');
        if (menu) menu.style.display = 'none';
      }, 160);
    });
    $('#partPrevPageBtn')?.addEventListener('click', () => loadParts(Math.max(1, (state.masterSearch.page || 1) - 1)).catch((error) => toast(error.message, 'error')));
    $('#partNextPageBtn')?.addEventListener('click', () => loadParts((state.masterSearch.page || 1) + 1).catch((error) => toast(error.message, 'error')));
    $('#addDealerBtn')?.addEventListener('click', openAddDealerModal);
    $('#editSelectedDealerBtn')?.addEventListener('click', () => {
      const selected = Array.from(state.dealerMasterSelected);
      if (!selected.length) return toast('Please select a dealer to edit.', 'error');
      if (selected.length > 1) return toast('Please select only one dealer to edit.', 'error');
      editDealerMaster(selected[0]);
    });
    ['#closeDealerModalBtn', '#cancelDealerModalBtn'].forEach((selector) => $(selector)?.addEventListener('click', closeDealerModal));
    $('#dealerModal')?.addEventListener('click', (event) => { if (event.target.id === 'dealerModal') closeDealerModal(); });
    const dealerModalForm = $('#dealerModalForm');
    const dealerModalSubmit = $('button[type="submit"]', dealerModalForm);
    dealerModalSubmit?.addEventListener('click', (event) => {
      event.preventDefault();
      if (!dealerModalForm.reportValidity()) return;
      dealerModalForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    dealerModalForm?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const submitButton = $('button[type="submit"]', form);
      const messageNode = $('#dealerModalMessage');
      const payload = formObject(form);
      const mode = payload.mode;
      payload.active = payload.active !== 'false';
      delete payload.mode;
      if (submitButton) {
        submitButton.disabled = true;
        submitButton.textContent = mode === 'edit' ? 'Updating Dealer…' : 'Saving Dealer…';
      }
      if (messageNode) {
        messageNode.hidden = false;
        messageNode.textContent = mode === 'edit' ? 'Saving dealer and linked records…' : 'Saving dealer…';
        messageNode.className = 'form-message';
      }
      try {
        if (mode === 'edit') {
          const originalCode = cleanDealerCode(form.dataset.originalDealerCode || payload.dealerCode);
          await api(`/api/master/dealers/${encodeURIComponent(originalCode)}`, { method: 'PUT', body: payload });
          toast('Dealer details updated successfully.');
        } else {
          await api('/api/master/dealers', { method: 'POST', body: payload });
          toast('Dealer created successfully.');
          $('#dealerFilterForm').reset();
          state.dealerMasterPage = 1;
        }
        closeDealerModal();
        await loadDealers({ force: true });
      } catch (error) {
        const message = error.status === 409 || /dealer code already exists/i.test(error.message || '') ? 'Dealer Code already exists.' : error.message || 'Dealer could not be saved.';
        if (messageNode) {
          messageNode.textContent = message;
          messageNode.className = 'form-message error';
          messageNode.hidden = false;
        }
        toast(message, 'error');
      } finally {
        if (submitButton) {
          submitButton.disabled = false;
          submitButton.textContent = mode === 'edit' ? 'Update Dealer' : 'Save Dealer';
        }
      }
    });
    $('#dealerFilterForm')?.addEventListener('submit', (event) => { event.preventDefault(); state.dealerMasterPage = 1; renderDealerMaster(); });
    $('#clearDealerFiltersBtn')?.addEventListener('click', () => { $('#dealerFilterForm').reset(); state.dealerMasterPage = 1; renderDealerMaster(); });
    ['#dealerFilterBrand', '#dealerFilterLocation', '#dealerFilterAuditUser', '#dealerFilterStatus'].forEach((selector) => $(selector)?.addEventListener('change', () => { state.dealerMasterPage = 1; renderDealerMaster(); }));
    $('#dealerSelectVisible')?.addEventListener('change', (event) => {
      $('#dealerMasterRows').querySelectorAll('.dealer-row-select').forEach((checkbox) => {
        if (event.target.checked) state.dealerMasterSelected.add(checkbox.dataset.code);
        else state.dealerMasterSelected.delete(checkbox.dataset.code);
      });
      renderDealerMaster();
    });
    $('#dealerMasterRows')?.addEventListener('change', (event) => {
      const checkbox = event.target.closest('.dealer-row-select');
      if (checkbox) {
        if (checkbox.checked) state.dealerMasterSelected.add(checkbox.dataset.code);
        else state.dealerMasterSelected.delete(checkbox.dataset.code);
        renderDealerMaster();
        return;
      }
      const select = event.target.closest('.dealer-audit-action');
      if (!select) return;
      const action = select.value;
      const dealerCode = select.dataset.code;
      const auditId = select.dataset.auditId;
      if (action === 'start') startNewAuditForDealer(dealerCode).catch((error) => toast(error.message, 'error'));
      else if (action === 'complete') handleAuditComplete(auditId, dealerCode).catch((error) => toast(error.message, 'error'));
      else if (action === 'lock') handleAuditLock(auditId, dealerCode).catch((error) => toast(error.message, 'error'));
      else if (action === 'reopen') handleAuditReopen(auditId, dealerCode).catch((error) => toast(error.message, 'error'));
      select.value = '';
    });
    $('#dealerMasterRows')?.addEventListener('click', (event) => {
      const edit = event.target.closest('.dealer-row-edit');
      if (edit) return editDealerMaster(edit.dataset.code);
      const remove = event.target.closest('.dealer-row-delete');
      if (remove) deleteDealerMaster(remove.dataset.code, remove.dataset.name).catch((error) => toast(error.message, 'error'));
    });
    $$('.dealer-sort').forEach((button) => button.addEventListener('click', () => {
      const key = button.dataset.sort;
      const sort = state.dealerMasterSort;
      state.dealerMasterSort = { key, direction: sort.key === key && sort.direction === 'asc' ? 'desc' : 'asc' };
      renderDealerMaster();
    }));
    $('#dealerPrevPage')?.addEventListener('click', () => { state.dealerMasterPage = Math.max(1, state.dealerMasterPage - 1); renderDealerMaster(); });
    $('#dealerNextPage')?.addEventListener('click', () => { state.dealerMasterPage += 1; renderDealerMaster(); });
    $('#dealerPageButtons')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-page]');
      if (button) { state.dealerMasterPage = Number(button.dataset.page) || 1; renderDealerMaster(); }
    });
    $('#binMasterForm')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const dealerCode = cleanDealerCode($('[name="dealerCode"]', event.currentTarget)?.value || '');
      try {
        const saved = await api('/api/bin-master/create', { method: 'POST', body: formObject(event.currentTarget) });
        toast('Bin created');
        event.currentTarget.reset();
        $('[name="dealerCode"]', event.currentTarget).value = dealerCode;
        if ($('#binManagementDealer')) $('#binManagementDealer').value = dealerCode;
        $('#binManagementSearch').value = '';
        $('#binManagementCategory').value = '';
        $('#binManagementFilterStatus').value = '';
        state.binMasterPage = 1;
        $('#binCreateDialog')?.close?.();
        await loadBins();
        if ($('#plainBinDealer')) $('#plainBinDealer').value = dealerCode;
        await loadPlainBinOptions();
        if (saved.bin?.binCode) {
          state.plainBinSelectedBins = new Set([cleanDealerCode(saved.bin.binCode)]);
          $$('.plain-bin-option').forEach(box => { box.checked = state.plainBinSelectedBins.has(cleanDealerCode(box.value)); });
          updatePlainBinSelectedView();
        }
      } catch (error) { toast(error.message, 'error'); }
    });
    $('#bulkBinForm')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const dealerCode = cleanDealerCode($('[name="dealerCode"]', event.currentTarget)?.value || '');
      try {
        const data = await api('/api/bin-master/bulk-create', { method: 'POST', body: formObject(event.currentTarget) });
        $('#bulkBinStats').textContent = `Created ${data.createdCount} | Skipped duplicates ${data.skippedDuplicateCount || data.duplicateCount || 0}`;
        if ($('#binManagementDealer')) $('#binManagementDealer').value = dealerCode;
        $('#binManagementSearch').value = '';
        $('#binManagementCategory').value = '';
        $('#binManagementFilterStatus').value = '';
        state.binMasterPage = 1;
        $('#binCreateDialog')?.close?.();
        await loadBins();
        if ($('#plainBinDealer')) $('#plainBinDealer').value = dealerCode;
        await loadPlainBinOptions();
        const createdCodes = (data.bins || []).map(bin => cleanDealerCode(bin.binCode));
        if (createdCodes.length) {
          state.plainBinSelectedBins = new Set(createdCodes);
          $$('.plain-bin-option').forEach(box => { box.checked = state.plainBinSelectedBins.has(cleanDealerCode(box.value)); });
          $('#plainBinLabelMode').value = 'bulk';
          $('#plainBulkBinLocations').value = createdCodes.join('\n');
          updatePlainBinSelectedView();
        }
        toast(`Created ${data.createdCount} bins; skipped ${data.skippedDuplicateCount || 0} duplicates.`);
      } catch (error) { toast(error.message, 'error'); }
    });

    $('#plainLoadBinsBtn')?.addEventListener('click', () => loadPlainBinOptions().catch((error) => toast(error.message, 'error')));
    $('#plainShowBinsBtn')?.addEventListener('click', () => showPlainBinLocations().catch((error) => toast(error.message, 'error')));
    $('#plainBinLabelMode')?.addEventListener('change', () => {
      updatePlainBinLabelMode();
      loadPlainBinOptions().catch((error) => toast(error.message, 'error'));
    });
    $('#plainBinOutputMode')?.addEventListener('change', updatePlainBinOutputMode);
    $('#plainBinDealer')?.addEventListener('change', () => loadPlainBinOptions().catch((error) => toast(error.message, 'error')));
    $('#plainBinSelectButton')?.addEventListener('click', (event) => {
      event.stopPropagation();
      const panel = $('#plainBinSelectPanel');
      if (!panel) return;
      panel.hidden = !panel.hidden;
      $('#plainBinSelectControl')?.classList.toggle('open', panel.hidden === false);
    });
    $('#plainBinSelectPanel')?.addEventListener('click', (event) => event.stopPropagation());
    $('#plainBinSelectPanel')?.addEventListener('change', (event) => {
      const box = event.target.closest('.plain-bin-option');
      if (!box) return;
      const value = cleanDealerCode(box.value || '');
      if (box.checked) state.plainBinSelectedBins.add(value);
      else state.plainBinSelectedBins.delete(value);
      updatePlainBinSelectedView();
      renderPlainBinShowList(state.plainBinLocations || []);
    });
    $('#plainBinSelectedList')?.addEventListener('click', (event) => {
      const button = event.target.closest('.plain-bin-chip-remove');
      if (!button) return;
      const value = cleanDealerCode(button.dataset.bin || '');
      state.plainBinSelectedBins.delete(value);
      const option = $(`.plain-bin-option[value="${CSS.escape(value)}"]`, $('#plainBinSelectPanel'));
      if (option) option.checked = false;
      updatePlainBinSelectedView();
      renderPlainBinShowList(state.plainBinLocations || []);
    });
    document.addEventListener('click', () => {
      const panel = $('#plainBinSelectPanel');
      if (!panel) return;
      panel.hidden = true;
      $('#plainBinSelectControl')?.classList.remove('open');
    });
    $('#plainBinRangeBtn')?.addEventListener('click', () => {
      try {
        const range = expandCodeRange($('#plainBinRangeFrom').value, $('#plainBinRangeTo').value);
        if (!range.length) throw new Error('Enter a valid bulk bin range');
        const existing = String($('#plainBulkBinLocations').value || '').split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
        const combined = [...existing, ...range];
        const seen = new Set();
        $('#plainBulkBinLocations').value = combined.filter((item) => {
          const key = item.toUpperCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        }).join('\n');
        $('#plainBinLabelMode').value = 'bulk';
        updatePlainBinLabelMode();
        schedulePlainBinPreview();
        toast(`${range.length} bin location label(s) added`);
      } catch (error) {
        toast(error.message, 'error');
      }
    });
    $('#plainBinLabelPdfBtn')?.addEventListener('click', () => {
      try {
        const items = plainBinLabelItemsFromInput();
        if (!items.length) throw new Error('Enter at least one bin location');
        const qrMode = $('#plainBinOutputMode')?.value === 'part-bin-qr';
        downloadPost('/api/qr/bin-location-label-pdf', {
          items,
          ...plainBinLabelOptions()
        }, qrMode ? 'Daksh_QR_Bin_Part_Labels.pdf' : 'Daksh_Bin_Location_Labels.pdf').catch((error) => toast(error.message, 'error'));
      } catch (error) {
        toast(error.message, 'error');
      }
    });
    ['plainBinParts', 'plainBulkBinLocations', 'plainBinRangeFrom', 'plainBinRangeTo', 'plainBinPaperSize', 'plainBinOrientation', 'plainBinPaperWidth', 'plainBinPaperHeight', 'plainBinLabelWidth', 'plainBinLabelHeight', 'plainBinColumns', 'plainBinMaxParts', 'plainBinMarginMm', 'plainBinGapMm', 'plainBinFontSize', 'plainPartFontSize'].forEach((id) => {
      $(`#${id}`)?.addEventListener('input', schedulePlainBinPreview);
      $(`#${id}`)?.addEventListener('change', schedulePlainBinPreview);
    });

    $('#backupDbBtn').addEventListener('click', () => downloadGet('/api/backup/download', 'Daksh_Inventory_Backup.json').catch((error) => toast(error.message, 'error')));
    $('#refreshAuditBackupsBtn')?.addEventListener('click', () => loadAuditBackups().catch((error) => toast(error.message, 'error')));
    $('#applyAuditBackupFiltersBtn')?.addEventListener('click', () => loadAuditBackups().catch((error) => toast(error.message, 'error')));
    $('#resetAuditBackupFiltersBtn')?.addEventListener('click', () => setTimeout(() => loadAuditBackups().catch((error) => toast(error.message, 'error')), 0));
    $('#auditBackupRows')?.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-id]');
      if (!button) return;
      const archiveId = button.dataset.id;
      if (button.classList.contains('preview-audit-backup')) previewAuditBackup(archiveId).catch((error) => toast(error.message, 'error'));
      if (button.classList.contains('restore-audit-backup')) restoreAuditBackup(archiveId).catch((error) => toast(error.message, 'error'));
      if (button.classList.contains('download-audit-backup')) downloadGet(`/api/audit-backup/download?archiveId=${encodeURIComponent(archiveId)}`, `${archiveId.replace(/\.(json|zip)$/i, '')}.zip`).catch((error) => toast(error.message, 'error'));
      if (button.classList.contains('remove-audit-backup')) removeAuditBackup(archiveId).catch((error) => toast(error.message, 'error'));
    });
    $('#cancelAuditRestoreBtn')?.addEventListener('click', () => cancelAuditRestore().catch((error) => toast(error.message, 'error')));
    $('#dedupeBtn').addEventListener('click', async () => {
      if (!window.confirm('Run deduplication now?')) return;
      const data = await api('/api/scans/deduplicate', { method: 'POST', body: {} });
      toast(`Deduplication complete: ${data.deletedCount} removed`);
      await loadScanHistory();
    });
    $$('.admin-delete-tab').forEach((button) => button.addEventListener('click', () => switchAdminDeleteTab(button.dataset.adminDeleteTab).catch(() => {})));
    $('#permanentCleanupDealer')?.addEventListener('change', () => {
      permanentCleanupPreviewData = null;
      $('#permanentCleanupPreview').innerHTML = 'Preview the selected dealer to calculate affected record counts.';
      $('#permanentCleanupPreview').classList.add('muted');
      updatePermanentCleanupActions();
    });
    $('#permanentCleanupPreviewBtn')?.addEventListener('click', () => previewPermanentCleanup().catch((error) => toast(error.message, 'error')));
    $('#permanentDeleteDataBtn')?.addEventListener('click', () => executePermanentCleanup('DELETE_DATA').catch((error) => toast(error.message, 'error')));
    $('#permanentDeleteDealerBtn')?.addEventListener('click', () => executePermanentCleanup('DELETE_DEALER').catch((error) => toast(error.message, 'error')));
    $('#dealerDeleteDealer')?.addEventListener('change', () => {
      state.adminDeleteRows = [];
      state.adminDeleteSelectedIds = new Set();
      renderAdminDeleteRows();
      setAdminDeleteMessage('Dealer selected. Click Show Parts to load available scans.');
    });
    $('#dealerShowPartsBtn')?.addEventListener('click', () => showDealerDeleteParts().catch((error) => toast(error.message, 'error')));
    $('#dealerPreviewDeleteBtn')?.addEventListener('click', () => previewDealerDelete().catch((error) => toast(error.message, 'error')));
    $('#dealerDeleteSelectedBtn')?.addEventListener('click', () => deleteDealerSelectedRows().catch((error) => toast(error.message, 'error')));
    $('#dealerDeleteAllBtn')?.addEventListener('click', () => deleteAllForDealer().catch((error) => toast(error.message, 'error')));
    $('#dealerDeleteSearch')?.addEventListener('input', renderAdminDeleteRows);
    $('#dealerDeleteSelectAll')?.addEventListener('change', (event) => {
      adminDeleteVisibleRows().forEach((row) => {
        if (event.target.checked) state.adminDeleteSelectedIds.add(row.id);
        else state.adminDeleteSelectedIds.delete(row.id);
      });
      renderAdminDeleteRows();
    });
    $('#dealerDeleteForm')?.addEventListener('reset', () => setTimeout(resetDealerDelete, 0));
    $('#locationCheckCountBtn')?.addEventListener('click', () => checkLocationDeleteCount().catch((error) => toast(error.message, 'error')));
    $('#locationDeleteBtn')?.addEventListener('click', () => deleteLocationData().catch((error) => toast(error.message, 'error')));
    $('#locationDeleteForm')?.addEventListener('reset', () => setTimeout(resetLocationDelete, 0));
    $('#restoreDbForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      await api('/api/backup/restore', { method: 'POST', body: new FormData(event.currentTarget) });
      toast('Database restored');
      await refreshAll();
    });
    $$('.dealer-access-select').forEach((select) => {
      select.addEventListener('change', updateDealerAccessBoxes);
    });
    $('#dealerAuditUserSelect')?.addEventListener('change', applySelectedAuditUserToForm);
    $('#createUserForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      try {
        const payload = formObject(form);
        if (payload.role !== 'admin' && !cleanDealerAccessInput(payload.dealerAccess).length) {
          payload.dealerAccess = selectedScanDealerCode() || selectedDashboardDealerCode() || (state.activeAudit && state.activeAudit.dealerCode) || '';
        }
        payload.dealerAccess = cleanDealerAccessInput(payload.dealerAccess);
        payload.approved = $('[name="approved"]', form).checked;
        payload.active = $('[name="active"]', form).checked;
        const data = await api('/api/users/create', { method: 'POST', body: payload });
        toast('User created');
        form.reset();
        renderDealerAccessOptions();
        $('[name="approved"]', form).checked = true;
        $('[name="active"]', form).checked = true;
        showCreatedUser(data.user);
        renderAuditUserOptions();
        closeCreateUserModal();
      } catch (error) {
        toast(error.message, 'error');
      }
    });
    $('#editUserForm')?.addEventListener('submit', (event) => saveEditedUser(event).catch((error) => {
      const message = $('#editUserMessage');
      message.className = 'form-message error';
      message.textContent = error.message || 'User update failed';
    }));
    $('#closeEditUserModalBtn')?.addEventListener('click', closeEditUserModal);
    $('#cancelEditUserBtn')?.addEventListener('click', closeEditUserModal);
    $('#editUserModal')?.addEventListener('click', (event) => {
      if (event.target.id === 'editUserModal') closeEditUserModal();
    });
    $('#openCreateUserModalBtn')?.addEventListener('click', openCreateUserModal);
    $('#closeCreateUserModalBtn')?.addEventListener('click', closeCreateUserModal);
    $('#cancelCreateUserBtn')?.addEventListener('click', closeCreateUserModal);
    $('#createUserModal')?.addEventListener('click', (event) => {
      if (event.target.id === 'createUserModal') closeCreateUserModal();
    });
    $('#refreshUsersBtn').addEventListener('click', () => loadUsers({ force: true }).then(() => toast('Users refreshed')).catch((error) => toast(error.message, 'error')));
    $('#userRows')?.addEventListener('change', onUserActionChange);
    $('#userRows')?.addEventListener('click', (event) => {
      const menuToggle = event.target.closest('.user-row-actions-toggle');
      if (menuToggle) {
        positionUserActionsMenu(menuToggle);
        return;
      }
      const button = event.target.closest('.user-force-logout-icon');
      if (button && !button.disabled) {
        const username = button.dataset.username || 'this user';
        if (!window.confirm(`Force logout ${username}? They will need to sign in again.`)) return;
        api('/api/auth/force-logout', {
          method: 'POST',
          body: { userId: button.dataset.id, reason: 'Force logout from User & Session Control' }
        }).then(async (result) => {
          toast(result.ended ? `${username} was logged out.` : result.message);
          if (result.ended) patchUserInState(button.dataset.id, { session: { status: 'Offline' } });
        }).catch((error) => toast(error.message, 'error'));
        return;
      }
    });
    document.addEventListener('pointerdown', (event) => {
      if (event.target.closest?.('.user-row-actions-menu, .user-row-actions-toggle')) return;
      document.querySelectorAll('.user-row-actions-menu:not([hidden])').forEach(closeUserActionsMenu);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      document.querySelectorAll('.user-row-actions-menu:not([hidden])').forEach(closeUserActionsMenu);
    });
    $('.user-management-table-wrap')?.addEventListener('scroll', () => {
      document.querySelectorAll('.user-row-actions-menu:not([hidden])').forEach(closeUserActionsMenu);
    }, { passive: true });
    window.addEventListener('resize', syncUserStickyOffsets, { passive: true });
    $('#userRows')?.addEventListener('change', (event) => {
      if (!event.target.matches('.user-row-select')) return;
      if (event.target.checked) selectedUserIds.add(String(event.target.dataset.id));
      else selectedUserIds.delete(String(event.target.dataset.id));
      updateUserBulkButton();
    });
    $('#userSearchInput')?.addEventListener('input', () => {
      if (userSearchTimer) clearTimeout(userSearchTimer);
      userSearchTimer = setTimeout(() => { userListPage = 1; renderUsers(); }, 250);
    });
    ['#userRoleFilter', '#userDealerFilter', '#userAccountFilter', '#userSessionFilter'].forEach((selector) => $(selector)?.addEventListener('change', () => { userListPage = 1; renderUsers(); }));
    $('#selectVisibleUsers')?.addEventListener('change', (event) => {
      $('#userRows')?.querySelectorAll('.user-row-select:not(:disabled)').forEach((checkbox) => { checkbox.checked = event.target.checked; });
      document.querySelectorAll('#userRows .user-row-select').forEach((checkbox) => {
        if (checkbox.checked) selectedUserIds.add(String(checkbox.dataset.id));
        else selectedUserIds.delete(String(checkbox.dataset.id));
      });
      updateUserBulkButton();
    });
    $('#clearUserFiltersBtn')?.addEventListener('click', () => {
      $('#userSearchInput').value = '';
      ['#userRoleFilter', '#userDealerFilter', '#userAccountFilter', '#userSessionFilter'].forEach((selector) => { if ($(selector)) $(selector).value = ''; });
      userListPage = 1;
      renderUsers();
    });
    $('#userPrevPageBtn')?.addEventListener('click', () => { userListPage = Math.max(1, userListPage - 1); renderUsers(); });
    $('#userNextPageBtn')?.addEventListener('click', () => { userListPage += 1; renderUsers(); });
    $('#forceLogoutSelectedBtn')?.addEventListener('click', async () => {
      const selected = state.users.filter((user) => selectedUserIds.has(String(user.id || user._id || '')) && user.session?.status === 'Active');
      if (!selected.length) return;
      const selectedIds = selected.map((user) => String(user.id || user._id || ''));
      if (!window.confirm(`Force logout ${selected.length} selected user(s)? Your current administrator session is excluded.`)) return;
      const button = $('#forceLogoutSelectedBtn');
      button.disabled = true;
      let ended = 0;
      try {
        for (const userId of selectedIds) {
          const result = await api('/api/auth/force-logout', { method: 'POST', body: { userId, reason: 'Bulk force logout from User & Session Control' } });
          if (result.ended) {
            ended += 1;
            patchUserInState(userId, { session: { status: 'Offline' } });
            selectedUserIds.delete(String(userId));
          }
        }
        toast(`${ended} user session(s) ended.`);
      } catch (error) {
        toast(error.message, 'error');
      } finally {
        updateUserBulkButton();
      }
    });
    $('#allowUnknownToggle')?.addEventListener('change', (event) => {
      localStorage.setItem('dakshAllowUnknown', event.target.checked ? 'true' : 'false');
      toast(event.target.checked ? 'Unknown save prompt enabled' : 'Unknown save prompt disabled');
    });
    $('#smartBinSuggestionToggle')?.addEventListener('change', () => saveSmartBinSuggestionSettings().catch((error) => toast(error.message, 'error')));
    $('#smartBinAllowMultipleLocationsToggle')?.addEventListener('change', () => saveSmartBinSuggestionSettings().catch((error) => toast(error.message, 'error')));
    $('#smartBinRequireReasonToggle')?.addEventListener('change', () => saveSmartBinSuggestionSettings().catch((error) => toast(error.message, 'error')));
    $('#smartBinMaxLocationsInput')?.addEventListener('change', () => saveSmartBinSuggestionSettings().catch((error) => toast(error.message, 'error')));
    $('#sessionRecoveryEnabled')?.addEventListener('change', () => saveAuthSessionSettings().catch((error) => toast(error.message, 'error')));
    $('#sessionHeartbeatInterval')?.addEventListener('change', () => saveAuthSessionSettings().catch((error) => toast(error.message, 'error')));
    $('#sessionActivityMonitoring')?.addEventListener('change', () => saveAuthSessionSettings().catch((error) => toast(error.message, 'error')));
    $('#smartBinExistingBinSelect')?.addEventListener('change', () => refreshSmartBinActionLabels(smartBinPromptPayload || {}));
    $('#smartBinUseExistingBtn')?.addEventListener('click', () => resolveSmartBinSuggestionAction('USE_EXISTING_BIN', smartBinPromptPayload || {}).catch((error) => toast(error.message, 'error')));
    $('#smartBinSaveNewBtn')?.addEventListener('click', () => resolveSmartBinSuggestionAction('SAVE_NEW_BIN', smartBinPromptPayload || {}).catch((error) => toast(error.message, 'error')));
    $('#smartBinCancelBtn')?.addEventListener('click', () => resolveSmartBinSuggestionAction('CANCEL', smartBinPromptPayload || {}).catch((error) => toast(error.message, 'error')));
  }

  function bindSocket() {
    if (!window.io) return;
    if (state.dashboardSocket) return;
    const socketOptions = { transports: ['websocket', 'polling'], reconnection: true, reconnectionAttempts: Infinity, reconnectionDelay: 1000, reconnectionDelayMax: 5000, auth: { token: state.token } };
    const socket = apiBaseUrl() ? window.io(apiBaseUrl(), socketOptions) : window.io(socketOptions);
    state.dashboardSocket = socket;
    socket.on('dealer-stock:upload:progress', (progress = {}) => {
      if (!state.dealerStockUploadId || progress.progressId !== state.dealerStockUploadId) return;
      const message = $('#dealerStockUploadMessage');
      if (!message) return;
      if (progress.stage === 'parsing') {
        message.textContent = 'Validating Dealer Stock...';
      } else if (progress.stage === 'validating') {
        message.textContent = `Validating ${progress.processed || 0} / ${progress.total || 0}`;
      } else if (progress.stage === 'processing') {
        message.textContent = `Processing ${progress.processed || 0} / ${progress.total || 0}`;
      }
    });
    socket.on('connect', () => {
      state.lastRealtimeAt = Date.now();
      socket.emit('device:hello', { deviceId: ensureDeviceId(), deviceName: 'Dashboard Browser', deviceType: 'web' });
      addConnectionLog('Device connected', 'success');
      // Re-read operational selectors after a reconnect so a central Bin
      // Master cleanup, mobile sync, or server restart cannot leave stale
      // source/destination choices visible in an already-open browser.
      if ($('#binTransfer')?.classList.contains('active')) {
        const dealer = binTransferCriteria().dealerCode || currentDealerCode();
        if (dealer) loadBinTransferBins(dealer).catch(console.warn);
      }
      if ($('#binTransfer')?.classList.contains('active') && $('#binLabelPrintTab')?.classList.contains('active')) loadPlainBinOptions().catch(console.warn);
      if ($('#dashboard')?.classList.contains('active')) queueDashboardRefresh(250);
    });
    if (state.dashboardHeartbeatTimer) clearInterval(state.dashboardHeartbeatTimer);
    state.dashboardHeartbeatTimer = setInterval(() => {
      if (!socket.connected) return;
      socket.emit('device:heartbeat', {
        deviceId: ensureDeviceId(),
        deviceName: 'Dashboard Browser',
        model: navigator.userAgent,
        serverUrl: state.serverInfo ? state.serverInfo.serverUrl : '',
        appVersion: 'web-dashboard'
      });
    }, 60000);
    socket.on('disconnect', (reason) => {
      console.warn('[DASHBOARD] socket disconnected', reason);
      addConnectionLog(`Socket disconnected: ${reason}`, 'warning');
    });
    socket.on('connect_error', (error) => {
      console.warn('[DASHBOARD] socket connect error', error.message);
      addConnectionLog(`Socket reconnecting: ${error.message}`, 'warning');
    });
    socket.on('scan:saved', (scan = {}) => {
      state.lastRealtimeAt = Date.now();
      if (scan && (scan.partNumber || scan.part || scan.scanId || scan.uniqueScanId)) {
        handleNewScan(scan).catch(console.warn);
      }
      markReportsStale('scan saved', { autoRefresh: false });
      // handleNewScan already inserts the committed scan into the visible list;
      // reloading full scan history after every save slows continuous scanning.
      if ($('#binTransfer')?.classList.contains('active')) {
        queueBinTransferStockRefresh();
        loadBinTransferHistory().catch(console.warn);
      }
    });
    socket.on('scan:duplicate', (scan = {}) => {
      state.lastRealtimeAt = Date.now();
      toast(`Duplicate scan: ${scan.partNumber || scan.part || ''}`, 'error');
    });
    socket.on('scan:deleted', () => {
      queueReconciliationRefresh('scan deleted');
      refreshPartStockSummary().catch(console.warn);
      if ($('#scan')?.classList.contains('active')) queueScanRefresh(500);
      if ($('#binTransfer')?.classList.contains('active')) queueBinTransferStockRefresh();
    });
    socket.on('scan:count:update', (payload = {}) => {
      state.lastRealtimeAt = Date.now();
    });
    socket.on('dashboard:update', (payload = {}) => {
      state.lastRealtimeAt = Date.now();
      markReportsStale('dashboard update');
      updateScannerStatusBar({ at: new Date() });
    });
    socket.on('inventory:update', (payload = {}) => {
      state.lastRealtimeAt = Date.now();
      markReportsStale('inventory update', { autoRefresh: false });
      if ($('#scan')?.classList.contains('active')) {
        if (payload.action === 'MOBILE_SCAN_CORRECTION' || payload.reason === 'scan-details-update') {
          loadScanHistory().catch(console.warn);
        } else {
          prependScanHistory(payload.scan || payload);
        }
      }
      if ($('#binTransfer')?.classList.contains('active') && $('#binLabelPrintTab')?.classList.contains('active')) loadPlainBinOptions().catch(console.warn);
      if ($('#binTransfer')?.classList.contains('active')) queueBinTransferStockRefresh();
    });
    socket.on('reports:update', () => {
      state.lastRealtimeAt = Date.now();
      markReportsStale('report broadcast');
      if ($('#binTransfer')?.classList.contains('active')) queueBinTransferStockRefresh();
    });
    socket.on('dealer-stock:update', (payload = {}) => {
      state.lastRealtimeAt = Date.now();
      markReportsStale('dealer stock update', { autoRefresh: false });
      state.dashboardLoaded = false;
      state.reportCache.clear();
      if ($('#dashboard')?.classList.contains('active')) loadDashboard({ force: true }).catch((error) => console.warn('[DASHBOARD] dealer stock refresh failed', error));
      // The upload response already carries the bounded preview, and the
      // submitting tab refreshes reconciliation exactly once after commit.
      if (payload.reason === 'dealer-stock-uploaded') return;
      if (activeReconDealer() && (!payload.dealerCode || cleanDealerCode(payload.dealerCode) === activeReconDealer())) {
        loadDealerStockPreview().catch(() => undefined);
        queueReconciliationRefresh('dealer stock update');
      }
    });
    socket.on('local-parts:update', (payload = {}) => {
      state.lastRealtimeAt = Date.now();
      markLocalPartsReportStale();
      const payloadDealer = cleanDealerCode(payload.dealerCode || '');
      const localDealer = localPartSelectedDealer();
      if ($('#localPartEntry')?.classList.contains('active') && (!payloadDealer || !localDealer || payloadDealer === localDealer)) {
        loadLocalPartHistory({ page: state.localPartPage }).catch(() => undefined);
      }
      if ($('#reports')?.classList.contains('active') && activeReportType() === 'local-parts') {
        const reportDealer = cleanDealerCode(reportParams().dealerCode || '');
        if (!payloadDealer || !reportDealer || payloadDealer === reportDealer) refreshLocalPartsReportIfVisible().catch(() => undefined);
      }
    });
    socket.on('mrp:updated', (scan = {}) => {
      state.lastRealtimeAt = Date.now();
      prependScanHistory(scan);
      markReportsStale('scan pricing update', { autoRefresh: false });
    });
    socket.on('scanner:activity', (activity = {}) => {
      state.lastRealtimeAt = Date.now();
      queueDeviceRefresh();
    });
    socket.on('scanner:status', (device = {}) => {
      updateScannerStatusBar({ connectedDevices: state.activeDeviceCount, activeScannerCount: state.activeDeviceCount, lastActivityAt: device.lastActivity || device.lastSeen || new Date() });
    });
    socket.on('stats:update', (payload = {}) => {
      state.lastRealtimeAt = Date.now();
    });
    socket.on('devices:update', () => queueDeviceRefresh(1200));
    socket.on('device:connected', () => {
      addConnectionLog('Device connected', 'success');
      queueDeviceRefresh(500);
    });
    socket.on('device:heartbeat', () => queueDeviceRefresh());
    socket.on('device:disconnected', () => {
      addConnectionLog('Device disconnected', 'warning');
      queueDeviceRefresh(500);
    });
    socket.on('audit:active', (audit) => {
      state.activeAudit = audit;
      updateActiveAuditUi();
      if (isAdmin()) loadBins().catch(console.warn);
      queueDashboardRefresh(250);
    });
    function handleInactiveAuditEvent(payload = {}) {
      const completedDealer = cleanDealerCode(payload.dealerCode || '');
      if (completedDealer && activeReconDealer() === completedDealer) {
        syncReconDealer('');
        clearReconciliationScope();
      }
      state.activeAudit = null;
      updateActiveAuditUi();
      if (isAdmin()) loadBins().catch(console.warn);
      queueDashboardRefresh(250);
      if (isAdmin()) loadDevices().catch(console.warn);
      loadDealers({ force: true }).catch(console.warn);
    }
    socket.on('audit:completed', handleInactiveAuditEvent);
    socket.on('audit:closed', handleInactiveAuditEvent);
    socket.on('audit:reopened', () => {
      loadActiveAudit({ silent: true, allowMissing: true }).catch(console.warn);
      loadDealers({ force: true }).catch(console.warn);
      queueDashboardRefresh(250);
    });
    socket.on('sync:started', () => {
      setHeaderSyncStatus('Syncing', true);
      addConnectionLog('Sync started', 'warning');
    });
    socket.on('sync:completed', (payload) => {
      state.lastRealtimeAt = Date.now();
      if (payload) rememberLastSyncTime(payload.completedAt || payload.lastSync || payload.lastSyncTime || payload.lastSuccessfulSyncAt);
      updateSyncBadges(payload || {});
      addConnectionLog('Sync completed', 'success');
      refreshAfterSync(payload || {}).catch(console.warn);
    });
    socket.on('syncData', (payload = {}) => {
      state.lastRealtimeAt = Date.now();
      // The single-scan realtime event already updated the visible row. The
      // scan acknowledgement is not a sync completion and must not trigger
      // full sync status, device, and dashboard reloads for every barcode.
      if (payload.source === 'sync-api') return;
      updateSyncBadges(payload || {});
      refreshAfterSync(payload || {}).catch(console.warn);
    });
    socket.on('sync:failed', () => {
      setHeaderSyncStatus('Failed', false);
      setDashboardSyncStatus('Failed', false);
      updateSyncBadges({ serverStatus: 'offline', databaseStatus: 'offline', db: 'disconnected' });
      addConnectionLog('Sync failed', 'error');
    });
    socket.on('catalogue:upload:progress', (payload = {}) => {
      const uploadId = String(payload.uploadId || '').trim();
      if (state.catalogueUploadSessionId && uploadId && uploadId !== state.catalogueUploadSessionId) return;
      if (uploadId) state.catalogueUploadSessionId = uploadId;
      setCatalogueUploadProgress(payload, { visible: true });
      const stage = String(payload.stage || '').toLowerCase();
      if (stage.includes('error') || stage.includes('complete') || stage.includes('blocked')) {
        setCatalogueUploadBusy(false, payload);
      }
    });
    socket.on('offline-queue:update', (payload = {}) => {
      updateScannerStatusBar({ pendingSyncCount: payload.queuedCount || syncCounts().total, at: new Date() });
      renderSyncQueue();
    });
    socket.on('dealers:update', () => loadDealers({ force: true }).catch(console.warn));
    socket.on('audit:prices-refreshed', () => {
      state.lastRealtimeAt = Date.now();
      refreshViewsAfterAuditPriceRefresh();
    });
    socket.on('master:update', (payload = {}) => {
      state.partMasterLookupCache.clear();
      state.reportFilterDropdownsLoadedAt = 0;
      markReportsStale('master update');
      if (payload.scope === 'bins') {
        const dealer = currentDealerCode();
        if (payload.dealerCode && cleanDealerCode(payload.dealerCode) !== cleanDealerCode(dealer)) return;
        const refresh = [];
        if ($('#binTransfer')?.classList.contains('active')) {
          refresh.push(loadBins(), loadBinTransferBins(dealer), loadBinLabelBins(dealer));
        }
        if ($('#binTransfer')?.classList.contains('active') && $('#binLabelPrintTab')?.classList.contains('active')) refresh.push(loadPlainBinOptions());
        if (refresh.length) Promise.all(refresh).catch(console.warn);
      }
      const jobs = [];
      if ($('#scan')?.classList.contains('active') && isAdmin()) jobs.push(loadBins());
      if ($('#reports')?.classList.contains('active')) jobs.push(loadCategories());
      if ($('#master')?.classList.contains('active')) {
        jobs.push(loadPartSearchFilters());
        if (normalizeUiRole(state.user?.role) === 'super_admin' || state.effectiveAccess['function:part-master-import']?.import === true) jobs.push(loadCatalogueRequiredColumns());
        if (normalizeUiRole(state.user?.role) === 'super_admin' || state.effectiveAccess['function:user-management']?.view === true) jobs.push(loadUsers());
      }
      queueDashboardRefresh(400);
      if (hasPartSearchFilter() || !$('#partMasterResultsCard')?.hidden) jobs.push(loadParts(state.masterSearch.page || 1));
      if (jobs.length) Promise.all(jobs).catch(console.warn);
    });
  }

  document.addEventListener('DOMContentLoaded', async () => {
    bootLog('DOMContentLoaded handler entered', {
      readyState: document.readyState,
      bodyChildren: document.body ? document.body.children.length : 0,
      appShellPresent: Boolean($('.app')),
      tokenPresent: Boolean(state.token)
    });
    let restoredView = {};
    try {
      if (!await validateSession()) {
        bootWarn('startup stopped: validateSession returned false');
        return;
      }
      startAuthSessionHeartbeat();
      loadApkDownloadInfo().catch((error) => console.warn('[APK] build info unavailable', error));
      if (!setUserChrome()) {
        bootWarn('startup stopped: setUserChrome returned false');
        return;
      }
      ensureDeviceId();
      initSidebarResize();
      bootLog('device id ensured', {
        deviceIdPresent: Boolean(storageGet('dakshDeviceId'))
      });
      restoreBarcodeScanDefaults();
      bootLog('binding dashboard UI start');
      bindNavigation();
      bindAccessControl();
      applyEffectiveAccess().catch(error => bootWarn('effective access load failed', errorDetails(error)));
      // Policy saves from a Super Admin session take effect for open Admin,
      // Audit and Mobile screens without requiring their users to clear cache.
      window.setInterval(() => {
        if (!document.hidden && normalizeUiRole(state.user?.role) !== 'super_admin') applyEffectiveAccess().catch(() => {});
      }, 15000);
      bindEvents();
      window.setTimeout(() => applyEffectiveAccess().catch(() => {}), 2000);
      enhanceCoreTables();
      bindSuggestions();
      bindMasterSearchSuggestions();
      bindUppercaseInputs();
      secureNewTabLinks();
      initReportTabs();
      initReportLayout();
      bootLog('binding dashboard UI complete', {
        sideLinks: $$('.side-link').length,
        views: $$('.view').length
      });
      renderSyncQueue();
      renderSyncLog();
      renderConnectionLog();
      resetReportPreview('Select filters to load report automatically.');
      applyReportFilterVisibility();
      restoredView = restoreActiveViewShell();
      bootLog('active view restored', restoredView);
      bootLog('socket bind start', {
        socketIoPresent: Boolean(window.io)
      });
      bindSocket();
      bootLog('socket bind complete');
      startDashboardFallbackRefresh();
      if (!(restoredView.viewId === 'master' && restoredView.hasPartSearch)) clearPartSearch();
      setAutoSyncState();
      window.addEventListener('online', () => syncPendingQueue({ silent: true, includeFailed: true }).catch(console.warn));
      window.addEventListener('storage', (event) => {
        if (event.key === 'dakshToken' && !event.newValue && !storageGet('dakshToken')) {
          bootWarn('storage event cleared token; redirecting to login');
          state.token = '';
          state.user = null;
          navigateTo('/', { replace: true });
        }
      });
      if (state.headerHeartbeatTimer) clearInterval(state.headerHeartbeatTimer);
      state.headerHeartbeatTimer = null;
      if (isMobileClient()) {
        state.headerHeartbeatTimer = setInterval(() => {
          if (!document.hidden) sendHeartbeat().catch(console.warn);
        }, 60000);
      }
      if (state.healthRefreshTimer) clearInterval(state.healthRefreshTimer);
      state.healthRefreshTimer = setInterval(() => {
        if (!document.hidden) loadHealth().catch(console.warn);
      }, 60000);
    } catch (error) {
      bootError('fatal startup failure before network refresh', errorDetails(error));
      toast(`Startup failed: ${error.message}`, 'error');
      return;
    }
    try {
      bootLog('network startup start');
      await connectDevice();
      bootLog('connectDevice complete');
      await sendHeartbeat();
      bootLog('initial heartbeat complete');
      await refreshAll();
      bootLog('refreshAll complete');
      await finishRestoredViewLoad(restoredView);
      bootLog('finishRestoredViewLoad complete', restoredView);
      secureNewTabLinks();
      restoreBarcodeScanDefaults();
      if ($('#scan')?.classList.contains('active')) await loadBarcodeBins().catch(() => null);
      bootLog('loadBarcodeBins complete or skipped');
      await syncPendingQueue({ silent: true, includeFailed: true });
      bootLog('initial syncPendingQueue complete');
      bootLog('DOMContentLoaded startup complete', {
        totalMs: Date.now() - uiBootStartedAt
      });
    } catch (error) {
      bootError('network startup failed', errorDetails(error));
      toast(error.message, 'error');
    }
  });

  async function loadApkDownloadInfo() {
    const card = document.querySelector('.device-downloads-card');
    const downloadLink = card?.querySelector('a[href="/api/apk/download"]');
    if (!card || !downloadLink) return;
    const oldLiteLink = card.querySelector('a[href="/api/apk/lite"]');
    if (oldLiteLink) oldLiteLink.remove();
    let info = card.querySelector('#androidApkBuildInfo');
    if (!info) {
      info = document.createElement('p');
      info.id = 'androidApkBuildInfo';
      info.className = 'muted apk-build-info';
      card.querySelector('.actions')?.insertAdjacentElement('afterend', info);
    }
    try {
      const response = await fetch('/api/apk/info', { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok || data.success !== true) throw new Error(data.message || 'APK unavailable');
      const isTesting = data.environment === 'testing';
      downloadLink.href = data.downloadUrl;
      downloadLink.textContent = `Download ${data.applicationName} APK`;
      const built = data.buildDate ? new Date(data.buildDate) : null;
      const buildLabel = built && !Number.isNaN(built.getTime()) ? built.toLocaleDateString() : 'unknown';
      info.textContent = `${isTesting ? 'Testing' : 'Production'} APK · v${data.version} · Built ${buildLabel}`;
      info.dataset.environment = data.environment;
    } catch (error) {
      downloadLink.removeAttribute('href');
      downloadLink.setAttribute('aria-disabled', 'true');
      info.textContent = error.message || 'The APK for this server is not available.';
    }
  }
})();
