const express = require('express');
const ExcelJS = require('exceljs');
const { randomUUID, createHash } = require('crypto');
const Inventory = require('../models/Inventory');
const DealerStock = require('../models/DealerStock');
const Bin = require('../models/Bin');
const MasterPart = require('../models/MasterPart');
const MasterCatalogue = require('../models/MasterCatalogue');
const Dealer = require('../models/Dealer');
const Audit = require('../models/Audit');
const Device = require('../models/Device');
const BluetoothDevice = require('../models/BluetoothDevice');
const BluetoothScanLog = require('../models/BluetoothScanLog');
const DeletedScanLog = require('../models/DeletedScanLog');
const DuplicateScanLog = require('../models/DuplicateScanLog');
const VerificationLog = require('../models/VerificationLog');
const AuditLog = require('../models/AuditLog');
const AuditCountEvent = require('../models/AuditCountEvent');
const auth = require('./auth');
const scanModification = require('../services/ScanModificationService');
const centralBins = require('../services/CentralBinService');
const { requireScanModification, assertScanModificationAccess } = require('../utils/scanModificationAccess');
const { stockMovementQuantity, stockAvailableQuantity, activeStockTransaction } = require('../utils/stockQuantity');
const { loadPartStock } = require('../services/StockCalculationService');
const { withDatabaseTransaction } = require('../services/prisma');
const { normalizePartNumber } = require('../utils/normalize');
const { defaultQuantityFromMoq } = require('../utils/partMoq');
const { parseScanValue } = require('../utils/scanParser');
const { findCataloguePart, cataloguePayload } = require('../utils/catalogue');
const { makeQrFingerprint, isDuplicateKeyError } = require('../utils/scanIdentity');
const masterValidation = require('../utils/masterValidation');
const { getActiveAudit, isCompletedAudit, publicAudit } = require('../utils/audit');
const { dateDebugPayload, formatIstDateTime, parseIstFilterDate, validDate } = require('../utils/time');
const { decorateScanValue, money } = require('../utils/inventoryValueEngine');
const { canonicalizePartCategory, resolveCategoryFromMaster } = require('../utils/categoryResolver');
const { uniqueReportScans } = require('../utils/reportScanIdentity');
const { applyMovementCountRules, reportTotals } = require('../utils/reportTotals');
const { summarizeAuditValuation } = require('../utils/auditValuation');
const { aggregateDealerStockRows } = require('../utils/dmsStockAggregation');
const { buildSmartBinSuggestion, normalizeBinLocation } = require('../utils/smartBinSuggestion');
const smartBinSettingsRoute = require('./settings');
const {
  getSmartBinSuggestion: getPartBinLocationSuggestion,
  recordPartBinLocationFromScan
} = require('../services/PartBinLocationService');
const duplicatePolicy = require('../utils/scanDuplicatePolicy');
const fittedStock = require('../utils/fittedStock');
const {
  activeInventoryValue,
  movementTypeValue,
  recomputeUpiInventoryState,
  remainingQtyValue,
  upiCodeValue
} = require('../utils/inventoryMovementState');
const { applyCacheHeaders, clearCache, getCachedResponse, invalidateCache } = require('../utils/safeCache');
const {
  MASTER_PRICE_SOURCE,
  MISSING_PART_MASTER_PRICE_MESSAGE,
  getPriceFromPartMaster,
  getPricesFromPartMaster,
  masterPriceScanFields,
  masterPriceMissing,
  priceFromPartMasterRecord,
  savedAuditPrice,
  scanWithSavedAuditPrice
} = require('../utils/partMasterPrice');
const { summarizeAuditCounts, PRICE_POLICY } = require('../services/AuditCountService');

const router = express.Router();
const VALID_TYPES = ['AUDIT', 'INWARD', 'OUTWARD', 'VERIFICATION', 'FITTED', 'DAMAGE'];
const BIN_REQUIRED_MESSAGE = 'Please enter/select the source bin location first.';
const INVALID_PART_MESSAGE = masterValidation.INVALID_PART_MESSAGE || 'Invalid part number - not found in master catalogue';
const NO_OUTWARD_STOCK_MESSAGE = 'Part is not available in the selected source bin.';
const VERIFICATION_FOUND_MESSAGE = 'Part Found';
const VERIFICATION_NOT_FOUND_MESSAGE = 'Part Not Found';
const SCAN_VERBOSE_LOGS = process.env.SCAN_VERBOSE_LOGS === 'true';
const realtimeRefreshDelay = Number(process.env.REALTIME_SCAN_REFRESH_DELAY_MS || 900);
const REALTIME_SCAN_REFRESH_DELAY_MS = Number.isFinite(realtimeRefreshDelay) && realtimeRefreshDelay >= 100
  ? realtimeRefreshDelay
  : 900;

/**
 * ====================================================================
 * INVENTORY ROUTE - DASHBOARD & STATISTICS COMPLIANCE
 * ====================================================================
 *
 * DASHBOARD STATS CALCULATION:
 *   totalScannedValue = SUM of finalInventoryValue from all records
 *
 * WHERE finalInventoryValue must be:
 *   - Calculated using decorateScanValue() from inventoryValueEngine.js
 *   - Based on scanned MRP or manual entered MRP only
 *   - NOT based on master MRP or current catalogue MRP
 *
 * CRITICAL:
 *   - dashboardStats() reads finalInventoryValue from database records
 *   - Each record already has finalInventoryValue calculated at save time
 *   - aggregation does NOT recalculate, only sums existing values
 *   - This ensures dashboard total == report total
 *
 * ====================================================================
 */
let bluetoothScanQueue = Promise.resolve();
const realtimeDashboardTimers = new Map();

function scanDebug(...args) {
  if (SCAN_VERBOSE_LOGS) console.info('[SCAN_DEBUG]', ...args);
}

async function sendCachedJson(res, namespace, query, builder, options = {}) {
  const result = await getCachedResponse(namespace, query, builder, options);
  applyCacheHeaders(res, result);
  return res.json(result.data);
}

function invalidateInventoryCaches(scope = {}, extraTags = []) {
  invalidateCache({
    tags: Array.from(new Set(['scan', 'report', 'dashboard', 'price', 'mobile', ...[].concat(extraTags || []).map((tag) => String(tag || '').trim()).filter(Boolean)])),
    scope
  });
}

function clean(value) {
  return String(value || '').trim();
}

function upper(value) {
  return clean(value).toUpperCase();
}

function normalizeScanType(value) {
  return movementTypeValue({ scanType: value || 'INWARD' });
}

function rawIdentity(input = {}) {
  return String(input.rawScanString || input.rawScan || input.rawBarcode || input.rawQR || input.rawUpi || input.upiNo || input.upiId || '').trim();
}

function acceptedStatuses() {
  return ['ACCEPTED', 'SUPERVISOR_APPROVED', 'OUTWARD_DONE'];
}

function nonVerificationScanClause() {
  return { $nor: [{ scanType: 'VERIFICATION' }, { type: 'VERIFICATION' }] };
}

function applyTransactionScanFilter(filter = {}) {
  return applyTestScanMode(filter, 'real');
}

function normalizeCategory(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const acronyms = new Set(['HDX', 'HHML', 'B2S2', 'HGP', 'HGO']);
  return text.split(' ').map((word) => {
    const upperWord = word.toUpperCase();
    if (acronyms.has(upperWord)) return upperWord;
    if (/^[A-Z0-9]+$/.test(word) || /^[a-z0-9]+$/.test(word)) return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    return word;
  }).join(' ');
}

function normalizeDealerCode(value) {
  const text = String(value || '').trim();
  const paren = text.match(/\(([^()]+)\)\s*$/);
  if (paren) return upper(paren[1]);
  const dash = text.match(/^([A-Za-z0-9_]{3,})\s+-\s+.+$/);
  return upper(dash ? dash[1] : text);
}

async function findMasterPart(partNumber, dealerCode = '') {
  return masterValidation.findMasterPart(partNumber, dealerCode);
}

async function getMasterPrice(partNumber, dealerCode = '', master = null, auditId = '') {
  const current = await getPriceFromPartMaster(partNumber, dealerCode);
  if (!auditId) return current;
  const part = normalizePartNumber(partNumber);
  const filter = {
    dealerCode: normalizeDealerCode(dealerCode),
    auditId: String(auditId).trim(),
    $or: [{ normalizedPartNumber: part }, { partNumber: part }, { part: part }]
  };
  const [savedScan, savedStock] = await Promise.all([
    Inventory.findOne(filter).sort({ timestamp: 1, createdAt: 1 }).lean(),
    DealerStock.findOne(filter).sort({ createdAt: 1 }).lean()
  ]);
  return savedAuditPrice(savedScan || savedStock, current || master) || current;
}

function missingMasterPriceResponse(res, partNumber = '') {
  return res.status(400).json({
    success: false,
    message: MISSING_PART_MASTER_PRICE_MESSAGE,
    partNumber: normalizePartNumber(partNumber)
  });
}

function scanIdentity(input, parsed) {
  const explicit = input.scanId || input.uniqueScanId || input.mobileScanId || input.localId;
  if (explicit) {
    return String(explicit).trim();
  }
  return randomUUID();
}

function firstValue(input = {}, keys = []) {
  for (const key of keys) {
    const value = input[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') return value;
  }
  return '';
}

function sourceLooksManual(input = {}) {
  const source = String(input.source || input.scanMode || '').trim().toLowerCase();
  return !source || /manual/.test(source);
}

function extractUpiId(input, parsed) {
  if (parsed && (parsed.upiNo || parsed.upiId)) return String(parsed.upiNo || parsed.upiId).trim();
  const direct = input.upiId || input.upiID || input.upiScanId || input.uniqueUpiId || input.transactionId || input.txnId;
  if (direct) return String(direct).trim();
  const raw = String(firstValue(input, ['rawScan', 'rawScanString', 'rawBarcode', 'rawScanValue', 'barcode', 'barcodeValue', 'scanValue', 'scanText']) || (parsed && parsed.rawScan) || '');
  const parsedScan = parseScanValue(raw);
  if (parsedScan.success && parsedScan.type === 'UPI') {
    return parsedScan.upiId || '';
  }
  const match = raw.match(/(?:upi|upid|upiid|txn|txnid|transaction|scanid)\s*[:=#-]?\s*([a-z0-9._/-]+)/i);
  return match ? match[1].trim() : '';
}

function buildSyncKey({ dealerCode, upiId, partNumber, scanType, timestamp }) {
  const time = timestamp instanceof Date ? timestamp.toISOString() : new Date(timestamp || Date.now()).toISOString();
  return [dealerCode || 'NO-DEALER', upiId || 'NO-UPI', partNumber || 'NO-PART', scanType || 'INWARD', time]
    .map((value) => String(value).trim().toUpperCase().replace(/\s+/g, '_'))
    .join('|');
}

function scanTimestamp(item = {}) {
  const raw = firstValue(item, [
    'timestamp',
    'scanTime',
    'scannedAt',
    'scanDateTime',
    'dateTime',
    'createdAt',
    'localCreatedAt',
    'localTimestamp'
  ]);
  if (!raw) return new Date();
  const parsed = raw instanceof Date ? raw : new Date(raw);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function inventoryMovementType(input = {}) {
  return movementTypeValue(input);
}

function inventoryUpiCode(input = {}) {
  return upiCodeValue({
    ...input,
    upiCode: input.upiCode || input.upiNo || input.upiId || input.upi || '',
    upiNo: input.upiCode || input.upiNo || input.upiId || input.upi || ''
  });
}

function inventoryActiveState(input = {}) {
  const movementType = inventoryMovementType(input);
  if (movementType !== 'INWARD') return false;
  return activeInventoryValue({
    ...input,
    movementType,
    scanType: input.scanType || input.type || movementType,
    remainingQty: input.remainingQty !== undefined ? input.remainingQty : input.qty !== undefined ? input.qty : input.quantity
  });
}

async function refreshInventoryUpiState(scan = {}) {
  const scope = {
    dealerCode: scan.dealerCode || '',
    auditId: scan.auditId || '',
    upiCode: scan.upiCode || scan.upiNo || scan.upiId || '',
    binLocation: scan.binLocation || scan.bin || ''
  };
  return recomputeUpiInventoryState(Inventory, scope);
}

function schedulePostSaveScanMaintenance(scan, req, { incrementalBinHistory = true } = {}) {
  const response = req && req.res;
  const run = () => setImmediate(() => {
    Promise.all([
      refreshInventoryUpiState(scan).catch((error) => {
        console.warn('[SCAN] inventory state refresh failed', error.message);
      }),
      recordPartBinLocationFromScan(scan, incrementalBinHistory ? { incremental: true } : {}).catch((error) => {
        console.warn('[SCAN] bin history update failed', error.message);
      })
    ]).catch(() => undefined);
  });
  if (response && !response.writableEnded) response.once('finish', run);
  else run();
}

async function refreshInventoryUpiScopes(rows = []) {
  const scopes = new Map();
  rows.forEach((row) => {
    const scope = {
      dealerCode: row.dealerCode || '',
      auditId: row.auditId || '',
      upiCode: row.upiCode || row.upiNo || row.upiId || '',
      binLocation: row.binLocation || row.bin || ''
    };
    const key = [
      normalizeDealerCode(scope.dealerCode),
      clean(scope.auditId),
      inventoryUpiCode(scope),
      upper(scope.binLocation || scope.bin || '')
    ].join('|');
    if (key && key.replace(/\|/g, '')) scopes.set(key, scope);
  });
  for (const scope of scopes.values()) {
    await refreshInventoryUpiState(scope).catch(() => undefined);
  }
}

function duplicateScanFilter(uniqueScanId, qrFingerprint, dealerCode = '', rawScan = '', upiNo = '', binLocation = '', auditId = '', userKey = '', scanType = '') {
  const terms = [];
  const dealer = normalizeDealerCode(dealerCode);
  const audit = String(auditId || '').trim();
  const type = upper(scanType);
  const scanKey = String(uniqueScanId || '').trim();
  if (scanKey) terms.push({ uniqueScanId: scanKey }, { scanId: scanKey }, { syncKey: scanKey });
  if (!terms.length) return null;
  const filter = {
    $or: terms
  };
  if (dealer) filter.dealerCode = dealer;
  if (audit) filter.auditId = audit;
  if (type) filter.scanType = type;
  return filter;
}

function duplicateLookupPayload(input = {}) {
  const partNumber = normalizePartNumber(input.partNumber || input.part || input.normalizedPartNumber || '');
  const dealerCode = normalizeDealerCode(input.dealerCode || input.dealer || '');
  const auditId = String(input.auditId || '').trim();
  const scanType = normalizeScanType(input.scanType || input.type || 'INWARD');
  const rawScan = String(input.rawScan || input.rawScanString || input.rawBarcode || input.rawQR || input.rawUpi || '').trim();
  const canonicalUpi = duplicatePolicy.canonicalUpiValue({
    ...input,
    partNumber,
    rawScanString: rawScan,
    rawScan
  });
  const directUpi = String(input.upiId || input.upiNo || input.upiCode || '').trim();
  const upiId = canonicalUpi || (normalizePartNumber(directUpi) === partNumber ? '' : directUpi);
  const rawUpiHash = duplicatePolicy.rawUpiHash({
    ...input,
    partNumber,
    dealerCode,
    auditId,
    scanType,
    rawScanString: rawScan
  });
  const globalUpiKey = duplicatePolicy.globalUpiKey({
    ...input,
    partNumber,
    dealerCode,
    auditId,
    scanType,
    upiCode: canonicalUpi || input.upiCode || upiId,
    upiNo: canonicalUpi || input.upiNo || upiId,
    upiId: canonicalUpi || input.upiId || upiId,
    rawScanString: rawScan,
    rawScan
  });
  const upiCode = inventoryUpiCode({
    ...input,
    partNumber,
    upiCode: canonicalUpi || input.upiCode || upiId,
    upiNo: canonicalUpi || input.upiNo || upiId,
    upiId: canonicalUpi || input.upiId || upiId,
    rawScanString: rawScan
  });
  return {
    ...input,
    partNumber,
    part: partNumber,
    normalizedPartNumber: partNumber,
    dealerCode,
    auditId,
    scanType,
    type: scanType,
    rawScan,
    rawScanString: rawScan,
    rawUpiHash,
    globalUpiKey,
    upiCode,
    movementType: scanType,
    activeInventory: scanType === 'INWARD'
  };
}

async function findBackendDuplicate(input = {}, options = {}) {
  const payload = duplicateLookupPayload(input);
  if (payload.scanType === 'VERIFICATION' || !payload.globalUpiKey) return null;

  const globalDuplicateFilter = duplicatePolicy.activeUpiDuplicateFilter(payload);
  const globalDuplicate = globalDuplicateFilter
    // The filter also matches legacy rows by their stored UPI aliases or raw
    // QR text. Requiring the newer hash here bypasses those compatibility
    // terms and lets an already-scanned UPI through.
    ? await Inventory.findOne(globalDuplicateFilter).sort({ timestamp: 1, createdAt: 1 }).lean()
    : null;
  if (globalDuplicate) {
    return {
      existing: globalDuplicate,
      upiDuplicate: true,
      reason: 'Duplicate QR/UPI already scanned',
      message: duplicatePolicy.duplicateUpiMessage(globalDuplicate)
    };
  }
  const identityFilter = duplicatePolicy.identityDuplicateFilter(payload);
  const existing = identityFilter ? await Inventory.findOne(identityFilter).sort({ timestamp: 1, createdAt: 1 }).lean() : null;
  if (existing) {
    return {
      existing,
      reason: 'Duplicate exact scan request',
      message: 'Duplicate scan request already processed.'
    };
  }
  return null;
}

function fittedScanIdentityFilter({ dealerCode, auditId, partNumber, regdNo, jobCardNo } = {}, includeDeleted = false) {
  const dealer = normalizeDealerCode(dealerCode);
  const audit = clean(auditId);
  const part = normalizePartNumber(partNumber);
  const regd = upper(regdNo);
  const job = upper(jobCardNo);
  if (!dealer || !part || !regd || !job) return null;
  const filter = {
    dealerCode: dealer,
    scanType: 'FITTED',
    regdNo: regd,
    jobCardNo: job,
    $or: [{ normalizedPartNumber: part }, { partNumber: part }, { part }]
  };
  if (audit) filter.auditId = audit;
  if (!includeDeleted) {
    filter.scanStatus = { $in: acceptedStatuses() };
    filter.syncStatus = 'synced';
    filter.isDuplicate = { $ne: true };
    filter.isDeleted = { $ne: true };
    filter.deletedAt = null;
  }
  return filter;
}

function fittedIdentityFilter(fields = {}) {
  return fittedScanIdentityFilter(fields, false);
}

function fittedAnyIdentityFilter(fields = {}) {
  return fittedScanIdentityFilter(fields, true);
}

function prepareFittedScan(scan = {}, qty = 0) {
  const sourceBin = upper(scan.binLocation || scan.bin || '');
  const autoDetected = Boolean(scan.autoDetectedBin || scan.binSelectionMode === 'AUTO_FITTED_STOCK' || scan.binSelectionMode === 'AUTO_UPI');
  const selectionMode = String(scan.binSelectionMode || '').trim();
  scan.binLocation = sourceBin;
  scan.bin = sourceBin;
  scan.binSelectionMode = sourceBin ? (autoDetected ? (selectionMode || 'AUTO_FITTED_STOCK') : 'MANUAL') : '';
  scan.autoDetectedBin = autoDetected;
  scan.isFitted = true;
  scan.fittedQty = Number(qty || scan.quantity || scan.qty || 1);
  scan.fittedLocation = 'VEHICLE';
  scan.status = 'FITTED_PENDING';
  scan.stockDeductedFromBin = sourceBin;
  return scan;
}

function numberValue(value, fallback = 0) {
  const parsed = Number(String(value === undefined || value === null || value === '' ? fallback : value).replace(/,/g, '').trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

function optionalNumber(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(String(value).replace(/,/g, '').trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

function booleanFlag(value) {
  return value === true || String(value).toLowerCase() === 'true' || value === 1 || value === '1';
}

function valuationFields({ masterPrice = null, master = null, qty = 0 } = {}) {
  const price = masterPrice || priceFromPartMasterRecord(master);
  return masterPriceScanFields(price, qty);
}

async function backfillDuplicateMrp(existing = {}, { partNumber = '', masterPrice = null, qty = 1 } = {}) {
  if (!existing || !existing._id) return existing;
  // Existing scan records are immutable during duplicate detection. Pricing
  // corrections must use the admin-only correction endpoint so they receive
  // an actor, reason, snapshot, and audit entry.
  void partNumber;
  void masterPrice;
  void qty;
  return existing;
}

function scanRawText(scan = {}) {
  return String(scan.rawScan || scan.rawScanString || scan.rawUpi || '').trim();
}

function getFirst(data, keys) {
  for (const key of keys) {
    const value = data[key.toLowerCase()];
    if (value !== undefined && value !== '') return value;
  }
  return '';
}

function parseKeyValueText(rawScan) {
  const data = {};
  const raw = String(rawScan || '');
  const pairs = raw.match(/[a-zA-Z][a-zA-Z0-9 _-]{0,24}\s*[:=]\s*[^|,;\n\r]+/g) || [];
  pairs.forEach((pair) => {
    const splitAt = pair.search(/[:=]/);
    const key = pair.slice(0, splitAt).trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    const value = pair.slice(splitAt + 1).trim();
    data[key] = value;
  });
  return data;
}

function parseQueryLikeText(rawScan) {
  const data = {};
  const raw = String(rawScan || '').trim();

  try {
    const parsedUrl = new URL(raw);
    parsedUrl.searchParams.forEach((value, key) => {
      data[key.toLowerCase().replace(/[^a-z0-9]/g, '')] = value;
    });
  } catch (error) {
    const normalized = raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : raw;
    const params = new URLSearchParams(normalized.replace(/[|;]/g, '&'));
    params.forEach((value, key) => {
      data[key.toLowerCase().replace(/[^a-z0-9]/g, '')] = value;
    });
  }

  return data;
}

function positiveEncodedQuantity(value) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  return require('../utils/scanParser').isQuantityToken(text) ? Number(text) : undefined;
}

function encodedQuantityError() {
  return 'Invalid or unsupported encoded quantity; manual review required.';
}

function parseRawScan(rawScan) {
  const raw = String(rawScan || '').trim();
  if (!raw) {
    return {
      part: '',
      upiNo: '',
      upiId: '',
      qty: undefined,
      quantityProvided: false,
      quantityError: '',
      mrp: undefined,
      mrpProvided: false,
      dlc: undefined,
      dlcProvided: false,
      bin: '',
      dealerCode: '',
      auditId: '',
      staffName: '',
      userName: '',
      type: '',
      rawScan: raw
    };
  }
  try {
    const parsedJson = JSON.parse(raw);
    if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
      const jsonPart = upper(firstValue(parsedJson, ['partNumber', 'partNo', 'part', 'sku', 'itemCode', 'item', 'p']));
      const jsonQtyKey = Object.keys(parsedJson).find((key) => ['qty', 'quantity', 'q'].includes(key.toLowerCase()));
      const quantityProvided = jsonQtyKey !== undefined;
      const jsonQty = quantityProvided ? positiveEncodedQuantity(parsedJson[jsonQtyKey]) : undefined;
      const jsonMrp = optionalNumber(firstValue(parsedJson, ['mrp', 'price']));
      const jsonDlc = optionalNumber(firstValue(parsedJson, ['dlc', 'cost', 'dealerPrice']));
      const jsonScanType = upper(firstValue(parsedJson, ['type', 'scanType', 'movement']));
      const jsonUpi = upper(firstValue(parsedJson, ['upiNo', 'upi', 'upiId', 'upiID', 'serial', 'sequence', 'transactionId', 'txnId']));
      return {
        part: normalizePartNumber(jsonPart),
        upiNo: jsonUpi,
        upiId: jsonUpi,
        qty: quantityProvided ? jsonQty : 1,
        quantityProvided,
        quantityError: quantityProvided && jsonQty === undefined ? encodedQuantityError() : '',
        mrp: jsonMrp,
        mrpProvided: jsonMrp !== undefined,
        dlc: jsonDlc,
        dlcProvided: jsonDlc !== undefined,
        bin: String(firstValue(parsedJson, ['bin', 'binLocation', 'location', 'rack']) || '').trim(),
        dealerCode: upper(firstValue(parsedJson, ['dealerCode', 'dealer', 'dc'])),
        auditId: String(firstValue(parsedJson, ['auditId', 'audit', 'auditNo', 'auditNumber']) || '').trim(),
        staffName: String(firstValue(parsedJson, ['staffName', 'staff', 'username', 'user', 'operator', 'scannedBy']) || '').trim(),
        userName: String(firstValue(parsedJson, ['userName', 'staffName', 'username', 'user']) || '').trim(),
        type: VALID_TYPES.includes(jsonScanType) ? jsonScanType : '',
        rawScan: raw
      };
    }
  } catch (error) {
    // Not JSON; continue with UPI/barcode text parsing.
  }

  const parsedScan = parseScanValue(raw);
  if (parsedScan.type === 'UPI' || parsedScan.type === 'HERO_SKU_LABEL') {
    return {
      upiNo: upper(parsedScan.upiId || ''),
      upiId: upper(parsedScan.upiId || ''),
      part: normalizePartNumber(parsedScan.partNumber),
      qty: parsedScan.quantity || 1,
      quantityProvided: parsedScan.type === 'UPI',
      quantityError: '',
      mrp: undefined,
      mrpProvided: false,
      dlc: undefined,
      dlcProvided: false,
      bin: '',
      dealerCode: '',
      auditId: '',
      staffName: '',
      userName: '',
      type: '',
      qrParsed: parsedScan.type === 'UPI',
      rawScan: raw
    };
  }
  const looksLikeSlashBarcode = raw.includes('/') && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  if (parsedScan.type === 'HERO_QR' || (looksLikeSlashBarcode && parsedScan.type !== 'HERO_SKU_LABEL')) {
    return {
      part: normalizePartNumber(parsedScan.partNumber || ''),
      upiNo: upper(parsedScan.upiId || ''),
      upiId: upper(parsedScan.upiId || ''),
      qty: undefined,
      quantityProvided: true,
      quantityError: encodedQuantityError(),
      mrp: undefined,
      mrpProvided: false,
      dlc: undefined,
      dlcProvided: false,
      bin: '',
      dealerCode: '',
      auditId: '',
      staffName: '',
      userName: '',
      type: '',
      rawScan: raw
    };
  }
  const queryData = parseQueryLikeText(raw);
  const kvData = parseKeyValueText(raw);
  const data = { ...queryData, ...kvData };
  const simpleTokens = raw.split(/[|,;\n\r\t ]+/).filter(Boolean);

  let part = upper(getFirst(data, ['partno', 'partnumber', 'part', 'pn', 'sku', 'item', 'p']));
  if (!part) {
    const partMatch = raw.match(/(?:part\s*no|part|pn|sku)\s*[:=#-]?\s*([a-z0-9._/-]+)/i);
    part = upper(partMatch ? partMatch[1] : '');
  }
  const rawLooksStructured = /[:?=&]|:\/\/|upi:|http/i.test(raw);
  if (!part && simpleTokens.length === 1 && !rawLooksStructured && isValidPartNumber(simpleTokens[0])) {
    part = upper(simpleTokens[0]);
  }

  const quantityKey = ['qty', 'quantity', 'q'].find((key) => Object.prototype.hasOwnProperty.call(data, key));
  const quantityProvided = quantityKey !== undefined;
  const quantityRaw = quantityProvided ? data[quantityKey] : undefined;
  const qty = quantityProvided ? positiveEncodedQuantity(quantityRaw) : undefined;
  const mrpRaw = getFirst(data, ['mrp', 'price']);
  const dlcRaw = getFirst(data, ['dlc', 'cost', 'dealerprice']);
  const mrp = optionalNumber(mrpRaw);
  const dlc = optionalNumber(dlcRaw);
  const bin = String(getFirst(data, ['bin', 'binlocation', 'location', 'rack']) || '').trim();
  const dealerCode = upper(getFirst(data, ['dealercode', 'dealer', 'dc']));
  const auditId = String(getFirst(data, ['auditid', 'audit', 'auditno', 'auditnumber']) || '').trim();
  const staffName = String(getFirst(data, ['staffname', 'staff', 'username', 'user', 'operator', 'scannedby']) || '').trim();
  const scanTypeText = upper(getFirst(data, ['type', 'scantype', 'movement']));
  const type = VALID_TYPES.includes(scanTypeText) ? scanTypeText : '';
  const upiNo = upper(getFirst(data, ['upino', 'upi', 'upiid', 'serial', 'sequence']));

  return {
    part,
    upiNo,
    upiId: upiNo,
    qty: quantityProvided ? qty : undefined,
    quantityProvided,
    quantityError: quantityProvided && qty === undefined ? encodedQuantityError() : '',
    mrp,
    mrpProvided: mrp !== undefined,
    dlc,
    dlcProvided: dlc !== undefined,
    bin,
    dealerCode,
    auditId,
    staffName,
    userName: staffName,
    type,
    rawScan: raw
  };
}

function resolveScanQuantity(parsed = {}, requestedQuantity, fallback = 1) {
  if (parsed.quantityError) {
    return { quantity: NaN, encoded: true, invalidRequest: false, error: parsed.quantityError };
  }
  if (parsed.quantityProvided) {
    return { quantity: parsed.qty, encoded: true, invalidRequest: false, error: '' };
  }
  const requestProvided = requestedQuantity !== undefined && requestedQuantity !== null && String(requestedQuantity).trim() !== '';
  const candidate = requestProvided ? optionalNumber(requestedQuantity) : optionalNumber(parsed.qty);
  return {
    quantity: candidate !== undefined ? candidate : fallback,
    encoded: false,
    invalidRequest: requestProvided && candidate === undefined,
    error: ''
  };
}

function isValidPartNumber(value) {
  const part = normalizePartNumber(value);
  return /^[A-Z0-9][A-Z0-9._/-]{2,39}$/.test(part) && !/^UPI$/i.test(part);
}

function normalizeSource(value, fallback = 'manual') {
  if (value && typeof value === 'object') {
    value = value.source || value.scanSource || value.entryMode || value.type || '';
  }
  const source = String(value || fallback).trim().toLowerCase();
  if (/regular[_\s-]*part.*manual|manual.*regular[_\s-]*part/.test(source)) return 'regular_part_manual';
  if (/excel.*(manual|upload)|manual.*excel/.test(source)) return 'excel_manual_upload';
  if (/manual/.test(source)) return 'manual';
  if (/bluetooth/.test(source)) return 'bluetooth_scanner';
  if (/ocr|ai/.test(source)) return 'ocr_label';
  if (/^qr$|qr[_\s-]*scan/.test(source)) return 'qr';
  if (/barcode/.test(source)) return 'barcode';
  if (/camera|mobile/.test(source)) return 'mobile';
  if (['manual', 'regular_part_manual', 'excel_manual_upload', 'scanner', 'bluetooth_scanner', 'import', 'api', 'ocr_label', 'qr'].includes(source)) return source;
  return fallback;
}

function isManualSource(source) {
  return ['manual', 'regular_part_manual'].includes(normalizeSource(source, ''));
}

function isManualEntryMode(input = {}, rawScanText = '', upiId = '', defaultSource = 'manual') {
  const sourceText = firstValue(input, ['entryMode', 'scanMode', 'scanSource', 'source']);
  const fallback = rawScanText || upiId ? 'barcode' : defaultSource;
  return isManualSource(normalizeSource(sourceText, fallback));
}

function sourceLabels(scan = {}) {
  const source = normalizeSource(scan.source || scan.scanSource || '', '');
  const deviceId = String(scan.deviceId || '').trim().toUpperCase();
  const channel = source === 'excel_manual_upload'
    ? 'Upload'
    : source === 'bluetooth_scanner'
    ? 'Bluetooth'
    : deviceId.startsWith('MOB-') || ['mobile', 'camera', 'qr', 'ocr_label'].includes(source)
    ? 'Mobile'
    : deviceId.startsWith('WEB-') || ['manual', 'regular_part_manual', 'excel_manual_upload', 'barcode', 'scanner'].includes(source)
      ? 'Web'
      : 'Server';
  const entryMode = source === 'regular_part_manual'
    ? 'Regular Part Manual Entry'
    : source === 'excel_manual_upload'
      ? 'Excel Manual Upload'
    : source === 'manual'
    ? 'Manual Entry'
    : source === 'bluetooth_scanner'
      ? 'Bluetooth Scanner'
    : source === 'ocr_label'
      ? 'OCR Label Scan'
      : ['barcode', 'scanner', 'qr', 'mobile', 'camera'].includes(source)
        ? 'Barcode/QR Scan'
        : 'System/API';
  return {
    entryMode,
    entryChannel: channel,
    scanSourceLabel: `${channel} ${entryMode}`
  };
}

function buildListQuery(query) {
  const filter = {};
  if (query.dealerCode) filter.dealerCode = normalizeDealerCode(query.dealerCode);
  if (query.auditId) filter.auditId = String(query.auditId).trim();
  if (query.category) filter.category = String(query.category).trim();
  if (query.type) filter.type = upper(query.type);

  const from = parseFilterDate(query.from);
  const to = parseFilterDate(query.to, true);
  if (from || to) {
    filter.timestamp = {};
    if (from && !Number.isNaN(from.getTime())) filter.timestamp.$gte = from;
    if (to && !Number.isNaN(to.getTime())) filter.timestamp.$lte = to;
  }
  return filter;
}

function parseFilterDate(value, endOfDay = false) {
  return parseIstFilterDate(value, endOfDay);
}

function testScanClause() {
  return {
    $or: [
      { dealerName: /Sync Test/i },
      { deviceId: /sync-test/i },
      { deviceName: /sync-test/i },
      { rawUpi: /SYNCPT|scan test/i },
      { rawScan: /SYNCPT|scan test/i },
      { rawScanString: /SYNCPT|scan test/i },
      { staffName: /sync test|test sync/i },
      { partName: /Sync Test/i },
      { partDescription: /Sync Test/i }
    ]
  };
}

function applyTestScanMode(filter = {}, mode = 'real') {
  const selected = String(mode || 'real').trim().toLowerCase();
  const clauses = [nonVerificationScanClause()];
  if (selected !== 'all') clauses.push(selected === 'test' ? testScanClause() : { $nor: testScanClause().$or });
  clauses.push(
    masterValidation.validScanClause(),
    { scanStatus: { $in: acceptedStatuses() } },
    { isDeleted: { $ne: true } },
    { deletedAt: null }
  );
  filter.syncStatus = 'synced';
  filter.isDuplicate = { $ne: true };
  filter.$and = (filter.$and || []).concat(clauses);
  return filter;
}

function applyRecentScanMode(filter = {}, mode = 'real') {
  return applyTestScanMode(filter, mode);
}

function dashboardDateScope(value, now = new Date()) {
  const range = String(value || '').trim().toLowerCase();
  if (!['today', '7d', '30d', 'audit'].includes(range)) return { range: '', timestamp: null, from: '', to: '' };
  if (range === 'audit') return { range, timestamp: null, from: '', to: '' };
  const days = range === '30d' ? 30 : (range === '7d' ? 7 : 1);
  const istDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
  const from = new Date(`${istDate}T00:00:00+05:30`);
  from.setUTCDate(from.getUTCDate() - (days - 1));
  const to = new Date(now);
  return {
    range,
    timestamp: { $gte: from, $lte: to },
    from: from.toISOString(),
    to: to.toISOString()
  };
}

async function activeDashboardScope(query = {}) {
  const filter = {};
  const requestedDealerCode = normalizeDealerCode(query.dealerCode || query.dealer || '');
  const requestedAuditId = clean(query.auditId || query.audit || '');
  if (requestedDealerCode && requestedDealerCode !== 'ALL') filter.dealerCode = requestedDealerCode;
  else filter.dealerCode = '__NO_DEALER_SELECTED__';
  if (requestedAuditId) filter.auditId = requestedAuditId;

  const activeAudit = filter.dealerCode !== '__NO_DEALER_SELECTED__'
    ? await getActiveAudit({ dealerCode: filter.dealerCode })
    : null;
  if (!filter.auditId && activeAudit && activeAudit.auditId) {
    filter.auditId = clean(activeAudit.auditId);
  }
  // The dashboard's "Current audit" view should remain useful after an audit
  // is completed. In that case there is no active audit, so use the dealer's
  // most recently started audit unless the caller explicitly selected one.
  if (!filter.auditId && filter.dealerCode !== '__NO_DEALER_SELECTED__') {
    const latestAudit = await Audit.findOne({ dealerCode: filter.dealerCode })
      .sort({ auditStartDate: -1, createdAt: -1 })
      .select('auditId')
      .lean();
    if (latestAudit && latestAudit.auditId) filter.auditId = clean(latestAudit.auditId);
  }
  if (!filter.auditId) filter.auditId = '__NO_AUDIT_SELECTED__';

  const dateScope = dashboardDateScope(query.range || query.dateRange || '');
  if (dateScope.timestamp) filter.timestamp = dateScope.timestamp;
  const reportQuery = {
    ...(filter.dealerCode ? { dealerCode: filter.dealerCode } : {}),
    ...(filter.auditId ? { auditId: filter.auditId } : {}),
    ...(dateScope.from ? { from: dateScope.from } : {}),
    ...(dateScope.to ? { to: dateScope.to } : {})
  };

  return {
    filter,
    reportQuery,
    range: dateScope.range,
    activeAudit: activeAudit ? publicAudit(activeAudit) : null
  };
}

function scanDashboardScope(scan = {}) {
  const filter = {};
  const dealerCode = normalizeDealerCode(scan.dealerCode || '');
  const auditId = clean(scan.auditId || '');
  if (dealerCode) filter.dealerCode = dealerCode;
  if (auditId) filter.auditId = auditId;
  return filter;
}

function stampDashboardScope(stats = {}, filter = {}) {
  stats.dealerCode = filter.dealerCode || '';
  stats.auditId = filter.auditId || '';
  return stats;
}

const DASHBOARD_BLANK_MARKERS = new Set(['', 'NULL', 'UNDEFINED', 'N/A', 'NA', '-']);
const dashboardSortCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function dashboardFirstNonBlank(scan = {}, fields = [], fallback = '') {
  for (const field of fields) {
    const value = String(scan[field] === undefined || scan[field] === null ? '' : scan[field]).trim();
    if (!DASHBOARD_BLANK_MARKERS.has(value.toUpperCase())) return value;
  }
  return fallback;
}

function dashboardUpperValue(scan = {}, fields = [], fallback = '') {
  return dashboardFirstNonBlank(scan, fields, fallback).toUpperCase();
}

function dashboardEventAt(scan = {}) {
  return scan.timestamp !== undefined && scan.timestamp !== null
    ? scan.timestamp
    : scan.scanTime !== undefined && scan.scanTime !== null
      ? scan.scanTime
      : scan.createdAt;
}

function dashboardComparable(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.getTime();
}

function compareDashboardValues(left, right) {
  const leftDate = dashboardComparable(left);
  const rightDate = dashboardComparable(right);
  if (leftDate !== null && rightDate !== null) return leftDate - rightDate;
  if (typeof left === 'number' || typeof right === 'number') return Number(left || 0) - Number(right || 0);
  const leftText = left instanceof Date ? left.toISOString() : left === undefined || left === null ? '' : String(left);
  const rightText = right instanceof Date ? right.toISOString() : right === undefined || right === null ? '' : String(right);
  return dashboardSortCollator.compare(leftText, rightText);
}

function compareDashboardEvent(left, right) {
  const eventOrder = compareDashboardValues(dashboardEventAt(left), dashboardEventAt(right));
  return eventOrder || dashboardSortCollator.compare(String(left._id || ''), String(right._id || ''));
}

function dashboardScanIdentity(scan = {}) {
  const raw = dashboardUpperValue(scan, ['rawUpi', 'rawScan', 'rawScanString', 'rawBarcode', 'rawQR', 'upiNo', 'upiId']);
  const qrFingerprint = dashboardFirstNonBlank(scan, ['qrFingerprint']);
  const syncKey = dashboardFirstNonBlank(scan, ['syncKey']);
  const source = dashboardUpperValue(scan, ['source', 'scanMode', 'entryMode']);
  const scope = [
    dashboardUpperValue(scan, ['dealerCode']),
    dashboardFirstNonBlank(scan, ['auditId']),
    dashboardUpperValue(scan, ['scanType', 'type'], 'INWARD')
  ].join('|');
  if (raw) return `${scope}|RAW|${raw}`;
  if (qrFingerprint) return `${scope}|QR|${qrFingerprint}`;
  if (syncKey && !/MANUAL/i.test(source)) return `${scope}|SYNC|${syncKey}`;
  return `${scope}|ROW|${String(scan._id || '')}`;
}

function dashboardNumber(scan = {}, fields = []) {
  const value = dashboardFirstNonBlank(scan, fields, '0');
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function dashboardAggregateSummary(rows = [], now = new Date()) {
  const uniqueByIdentity = new Map();
  (Array.isArray(rows) ? rows : []).forEach((scan) => {
    const identity = dashboardScanIdentity(scan);
    const current = uniqueByIdentity.get(identity);
    if (!current || compareDashboardEvent(scan, current) < 0) uniqueByIdentity.set(identity, scan);
  });

  const uniqueScans = Array.from(uniqueByIdentity.values());
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const liveCutoff = now.getTime() - 30 * 1000;
  const activeUsers = new Set();
  const distribution = new Map();
  const binQuantitiesByPart = new Map();
  let latestScan = null;
  let todayCount = 0;

  uniqueScans.forEach((scan) => {
    const eventAt = dashboardComparable(dashboardEventAt(scan));
    if (eventAt !== null && eventAt >= today.getTime()) {
      todayCount += 1;
    }
    const quantity = Math.abs(dashboardNumber(scan, ['qty', 'quantity']));
    const type = dashboardUpperValue(scan, ['scanType', 'type'], 'INWARD');
    const source = dashboardUpperValue(scan, ['source', 'scanSource', 'entryMode', 'entryChannel', 'scanMode']);
    const category = /MANUAL/i.test(source)
      ? 'MANUAL'
      : type === 'DAMAGE'
        ? 'DAMAGE'
        : ['FITTED', 'FITTED_RETURN'].includes(type)
          ? 'FITTED'
          : type === 'OUTWARD'
            ? 'OUTWARD'
            : 'INWARD';
    distribution.set(category, (distribution.get(category) || 0) + quantity);
    if (eventAt !== null && eventAt >= liveCutoff && scan.userId !== undefined && scan.userId !== null && scan.userId !== '') {
      activeUsers.add(String(scan.userId));
    }
    if (!latestScan || compareDashboardEvent(scan, latestScan) > 0) latestScan = scan;

    const part = dashboardUpperValue(scan, ['normalizedPartNumber', 'partNumber', 'part']);
    const bin = scan.binLocation !== undefined && scan.binLocation !== null
      ? scan.binLocation
      : scan.bin !== undefined && scan.bin !== null
        ? scan.bin
        : '';
    if (!part || bin === '') return;
    const signedQuantity = stockMovementQuantity({ ...scan, qty: quantity });
    let bins = binQuantitiesByPart.get(part);
    if (!bins) {
      bins = new Map();
      binQuantitiesByPart.set(part, bins);
    }
    bins.set(bin, (bins.get(bin) || 0) + signedQuantity);
  });

  const multipleBinPartCount = Array.from(binQuantitiesByPart.values())
    .filter((bins) => Array.from(bins.values()).filter((quantity) => quantity > 0).length > 1)
    .length;

  return {
    todayCount,
    latestScan: latestScan ? {
      time: dashboardEventAt(latestScan),
      part: dashboardUpperValue(latestScan, ['normalizedPartNumber', 'partNumber', 'part'])
    } : null,
    activeUserCount: activeUsers.size,
    distribution,
    multipleBinPartCount
  };
}

function dashboardSummaryForRows(rows = []) {
  const uniqueRows = new Map();
  (Array.isArray(rows) ? rows : []).forEach((row) => {
    const identity = dashboardScanIdentity(row);
    const current = uniqueRows.get(identity);
    if (!current || compareDashboardEvent(row, current) < 0) uniqueRows.set(identity, row);
  });
  const scans = Array.from(uniqueRows.values());
  const parts = new Set();
  let totalQuantity = 0;
  let actualValueDlc = 0;
  let actualValueMrp = 0;
  let totalPhysicalQty = 0;
  let fittedWorkshopQty = 0;
  let totalDealerStockQty = 0;
  scans.forEach((scan) => {
    const part = masterPartNumber(scan);
    if (part) parts.add(part);
    const qty = Math.abs(dashboardNumber(scan, ['qty', 'quantity']));
    const type = dashboardUpperValue(scan, ['scanType', 'type'], 'INWARD');
    const signed = stockMovementQuantity({ ...scan, qty });
    totalQuantity += qty;
    if (['INWARD', 'OUTWARD', 'DAMAGE', 'FITTED', 'FITTED_RETURN'].includes(type)) totalPhysicalQty += signed;
    if (type === 'FITTED') fittedWorkshopQty += qty;
    totalDealerStockQty += signed;
    const dlc = dashboardNumber(scan, ['finalDlcValue', 'dlcValue', 'actualStockValue', 'stockValue']);
    const mrp = dashboardNumber(scan, ['actualMrpValue']);
    actualValueDlc += dlc;
    actualValueMrp += mrp;
  });
  return {
    uniqueParts: parts.size,
    scanRows: scans.length,
    totalQuantity,
    totalPhysicalQty,
    totalFittedWorkshopQty: fittedWorkshopQty,
    totalDealerStockQty,
    totalActualStockValue: actualValueDlc,
    totalPhysicalDlcValue: actualValueDlc,
    totalActualMrpValue: actualValueMrp,
    lastScanTime: dashboardEventAt(scans.reduce((latest, scan) => !latest || compareDashboardEvent(scan, latest) > 0 ? scan : latest, null) || {}),
    lastScannedPart: dashboardUpperValue(scans.reduce((latest, scan) => !latest || compareDashboardEvent(scan, latest) > 0 ? scan : latest, null) || {}, ['normalizedPartNumber', 'partNumber', 'part']),
    auditCount: scans.length,
    duplicateCount: Math.max(0, (Array.isArray(rows) ? rows.length : 0) - scans.length),
    pendingSync: scans.filter((scan) => !['SYNCED', 'ACCEPTED', 'COMPLETED'].includes(dashboardUpperValue(scan, ['syncStatus'], 'PENDING'))).length,
    mismatchCount: 0,
    totalMasterParts: 0,
    totalDmsStockQty: 0
  };
}

async function dashboardRecentRows(filter = {}, limit = 12) {
  const cappedLimit = Math.max(0, Math.min(Number(limit || 12) || 12, 100));
  const recentFilter = applyRecentScanMode({ ...filter }, 'real');
  const rows = await Inventory.find(recentFilter)
    .sort({ timestamp: -1, createdAt: -1, _id: -1 })
    .limit(cappedLimit || 12)
    .lean();
  const scans = uniqueReportScans(rows.map((record) => publicScan(record)));
  const masterLookup = await masterLookupForScans(scans);
  return scans.map((record) => publicScanWithMaster(record, masterLookup));
}

function dashboardValuationRows(stockRows = [], scanRows = [], priceByPart = new Map(), dealerCode = '', auditId = '') {
  const aggregatedRows = aggregateDealerStockRows(stockRows);
  const physicalByPart = new Map();
  const uniqueScans = new Map();
  (Array.isArray(scanRows) ? scanRows : []).forEach((scan) => {
    const identity = dashboardScanIdentity(scan);
    const current = uniqueScans.get(identity);
    if (!current || compareDashboardEvent(scan, current) < 0) uniqueScans.set(identity, scan);
  });
  uniqueScans.forEach((scan) => {
    if (!activeStockTransaction(scan)) return;
    const partNumber = masterPartNumber(scan);
    if (!partNumber) return;
    const current = physicalByPart.get(partNumber) || { quantity: 0, priceSource: scan };
    current.quantity += stockAvailableQuantity(scan);
    if (compareDashboardEvent(scan, current.priceSource) > 0) current.priceSource = scan;
    physicalByPart.set(partNumber, current);
  });
  const stockByPart = new Map(aggregatedRows.map((row) => [
    normalizePartNumber(row.normalizedPartNumber || row.partNumber || row.partNo || row.part), row
  ]).filter(([partNumber]) => Boolean(partNumber)));
  const partNumbers = Array.from(new Set([...stockByPart.keys(), ...physicalByPart.keys()]));
  return partNumbers.map((partNumber) => {
    const stockRow = stockByPart.get(partNumber) || null;
    const physical = physicalByPart.get(partNumber) || { quantity: 0, priceSource: null };
    const priceSource = stockRow || physical.priceSource || {};
    const price = savedAuditPrice(priceSource, priceByPart.get(partNumber) || null);
    return {
      ...(stockRow || {}),
      dealerCode,
      auditId,
      partNumber,
      normalizedPartNumber: partNumber,
      dmsStock: stockRow ? Number(stockRow.dmsStock ?? stockRow.systemQty ?? 0) : 0,
      dlc: price?.dlc ?? null,
      mrp: price?.mrp ?? null,
      actualQuantity: physical.quantity,
      uploadedStockPresent: Boolean(stockRow)
    };
  });
}

async function dashboardDealerStockSummary(filter = {}, scanRows = [], stockRows = null) {
  const dealerCode = normalizeDealerCode(filter && filter.dealerCode);
  const auditId = clean(filter && filter.auditId);
  if (!dealerCode || dealerCode === 'ALL' || !auditId) {
    return {
      partLineCount: 0,
      dmsStockQty: 0,
      stockValue: 0,
      missingPriceLineCount: 0
    };
  }

  const rows = Array.isArray(stockRows) ? stockRows : await DealerStock.find({ dealerCode, auditId })
    .select('dealerCode auditId partNumber normalizedPartNumber partNo part dmsStock systemQty mrp dlp dlc currentCatalogueMRP currentCatalogueDLC')
    .lean();
  const aggregatedRows = aggregateDealerStockRows(rows);
  const partNumbers = Array.from(new Set([
    ...aggregatedRows.map((row) => normalizePartNumber(row.normalizedPartNumber || row.partNumber || row.partNo || row.part)),
    ...(Array.isArray(scanRows) ? scanRows.map(masterPartNumber) : [])
  ].filter(Boolean)));
  const priceByPart = partNumbers.length ? await getPricesFromPartMaster(partNumbers, dealerCode) : new Map();
  const pricedRows = dashboardValuationRows(rows, scanRows, priceByPart, dealerCode, auditId);
  const valuationSummary = summarizeAuditValuation(pricedRows);

  return {
    partLineCount: aggregatedRows.length,
    dmsStockQty: valuationSummary.totalSystemQty,
    stockValue: valuationSummary.totalDmsDlcValue,
    missingPriceLineCount: valuationSummary.dmsPriceMissingParts,
    valuationSummary,
    valuationComplete: valuationSummary.valuationComplete,
    priceExceptions: valuationSummary.priceExceptions
  };
}

async function dashboardStats(filter) {
  const dashboardNow = new Date();
  const liveCutoff = new Date(dashboardNow.getTime() - 30 * 1000);
  const duplicateFilter = {};
  if (filter && filter.dealerCode) duplicateFilter.dealerCode = filter.dealerCode;
  if (filter && filter.auditId) duplicateFilter.auditId = filter.auditId;
  if (filter && filter.timestamp) duplicateFilter.timestamp = filter.timestamp;

  const deviceScope = filter && filter.dealerCode ? { dealerCode: filter.dealerCode } : {};
  const catalogueScope = filter && filter.dealerCode ? { dealerCode: filter.dealerCode } : {};
  const failedFilter = { ...deviceScope };
  if (filter && filter.auditId) failedFilter.auditId = filter.auditId;
  if (filter && filter.timestamp) failedFilter.timestamp = filter.timestamp;

  const dealerCode = normalizeDealerCode(filter && filter.dealerCode);
  const auditId = clean(filter && filter.auditId);
  const dealerStockQuery = dealerCode && dealerCode !== 'ALL' && auditId
    ? DealerStock.find({ dealerCode, auditId })
      .select('dealerCode auditId partNumber normalizedPartNumber partNo part dmsStock systemQty mrp dlp dlc currentCatalogueMRP currentCatalogueDLC')
      .lean()
    : Promise.resolve([]);
  const [dashboardRows, activeDevices, allDevices, duplicateCount, failedCount, cataloguePartCount, dealerStockRows] = await Promise.all([
    Inventory.find(applyTestScanMode({ ...(filter || {}) }, 'real'))
      .select('id _id dealerCode auditId partNumber normalizedPartNumber part qty quantity bin binLocation scanType type source scanSource entryMode entryChannel scanMode userId timestamp scanTime createdAt scanStatus status isDeleted deletedAt syncStatus finalInventoryValue finalDlcValue dlcValue actualStockValue stockValue actualMrpValue')
      .lean()
      .then((rows) => ({ rows, summary: dashboardAggregateSummary(rows, dashboardNow) })),
    Device.countDocuments({ ...deviceScope, status: 'online', lastSeen: { $gte: liveCutoff } }),
    Device.countDocuments(deviceScope),
    DuplicateScanLog.countDocuments(duplicateFilter),
    Inventory.countDocuments({ ...failedFilter, syncStatus: 'failed', isDeleted: { $ne: true }, deletedAt: null }),
    MasterCatalogue.countDocuments(catalogueScope),
    dealerStockQuery
  ]);

  const dealerStockSummary = await dashboardDealerStockSummary(filter, dashboardRows.rows, dealerStockRows);
  const summary = dashboardSummaryForRows(dashboardRows.rows);
  const dashboardSummary = dashboardRows.summary;
  const lastScan = dashboardSummary.latestScan || {};
  const multipleBinPartCount = dashboardSummary.multipleBinPartCount;
  const todayCount = dashboardSummary.todayCount;
  const activeUserCount = dashboardSummary.activeUserCount;
  const distribution = Object.fromEntries(dashboardSummary.distribution);
  const inwardCount = Number(distribution.INWARD || 0);
  const outwardCount = Number(distribution.OUTWARD || 0);
  const manualCount = Number(distribution.MANUAL || 0);
  const damageCount = Number(distribution.DAMAGE || 0);
  const fittedCount = Number(distribution.FITTED || 0);
  const distributionTotal = inwardCount + outwardCount + manualCount + damageCount + fittedCount;
  const totalMasterParts = Number(cataloguePartCount || summary.totalMasterParts || 0);
  const uniqueParts = Number(summary.uniqueParts || 0);
  const auditCompletionPercent = totalMasterParts > 0 ? Math.min(100, (uniqueParts / totalMasterParts) * 100) : 0;
  const uploadedPartLineCount = Number(dealerStockSummary.partLineCount || summary.totalPartsUploaded || 0);
  const uploadedStockValue = Number(dealerStockSummary.partLineCount ? dealerStockSummary.stockValue : 0);
  const reportSystemStockValue = Number(summary.totalDmsStockValue || summary.totalDmsDlcValue || summary.dmsStockValueDLC || 0);
  const systemStockValue = dealerStockSummary.valuationSummary
    ? dealerStockSummary.valuationSummary.totalDmsDlcValue
    : Number(dealerStockSummary.partLineCount ? uploadedStockValue : reportSystemStockValue);

  return {
    totalUniqueScannedParts: uniqueParts,
    totalScanRecords: Number(summary.scanRows || summary.totalScans || 0),
    totalScannedQuantity: Number(summary.totalQuantity || summary.partsScanned || 0),
    physicalBinStockQty: Number(summary.totalPhysicalQty || 0),
    fittedWorkshopQty: Number(summary.totalFittedWorkshopQty || 0),
    totalDealerStockQty: Number(summary.totalDealerStockQty || 0),
    categoryWiseScannedCount: {},
    last10Scans: [],
    totalScannedToday: todayCount,
    totalInward: inwardCount,
    totalOutward: outwardCount,
    manualCount,
    fittedCount,
    auditCount: Number(summary.auditCount || 0),
    damageCount,
    failedCount: Number(failedCount || 0),
    activeDevices,
    offlineDevices: Math.max(0, Number(allDevices || 0) - Number(activeDevices || 0)),
    activeUsers: activeUserCount,
    pendingSync: Number(summary.pendingSync || 0),
    duplicateCount: Number(summary.duplicateCount || duplicateCount || 0),
    mismatchCount: Number(summary.mismatchCount || 0),
    multipleBinPartCount,
    totalMasterParts,
    auditCompletionPercent: Number(auditCompletionPercent.toFixed(1)),
    scanTypeDistribution: {
      inward: inwardCount,
      outward: outwardCount,
      manual: manualCount,
      damage: damageCount,
      fitted: fittedCount,
      total: distributionTotal
    },
    totalScannedValue: Number(dealerStockSummary.valuationSummary ? (dealerStockSummary.valuationSummary.totalPhysicalDlcValue ?? dealerStockSummary.valuationSummary.totalPhysicalDlcValueKnownSubtotal ?? 0) : (summary.totalPhysicalDlcValue ?? summary.totalActualStockValue ?? 0)),
    physicalDlcIncomplete: dealerStockSummary.valuationSummary ? dealerStockSummary.valuationSummary.totalPhysicalDlcValue == null : true,
    actualStockValueDLC: Number(dealerStockSummary.valuationSummary ? (dealerStockSummary.valuationSummary.totalPhysicalDlcValue ?? dealerStockSummary.valuationSummary.totalPhysicalDlcValueKnownSubtotal ?? 0) : (summary.totalPhysicalDlcValue ?? summary.totalActualStockValue ?? 0)),
    systemStockValue,
    masterStockValue: systemStockValue,
    totalSystemValue: systemStockValue,
    uploadedPartLineCount,
    dealerStockPartLines: uploadedPartLineCount,
    dealerStockDmsQty: Number(dealerStockSummary.dmsStockQty || summary.totalDmsStockQty || 0),
    dealerStockValue: Number(dealerStockSummary.stockValue || 0),
    dealerStockMissingPriceLines: Number(dealerStockSummary.missingPriceLineCount || 0),
    valuationSummary: dealerStockSummary.valuationSummary || null,
    valuationComplete: dealerStockSummary.valuationSummary?.valuationComplete !== false,
    actualStockValueMRP: Number(summary.totalActualMrpValue || summary.totalPhysicalMrpValue || 0),
    valuationBasis: 'DLC',
    lastScanTime: summary.lastScanTime || lastScan.time || null,
    lastScannedPart: summary.lastScannedPart || lastScan.part || ''
  };
}

function masterPartNumber(record = {}) {
  return normalizePartNumber(record.normalizedPartNumber || record.partNumber || record.partNo || record.part || '');
}

async function masterLookupForScans(scans = []) {
  const partNumbers = Array.from(new Set(scans.map(masterPartNumber).filter(Boolean)));
  if (!partNumbers.length) {
    return { byPart: new Map(), byDealer: new Map(), catalogueParts: new Set() };
  }
  const dealerCodes = Array.from(new Set(scans.map((scan) => normalizeDealerCode(scan.dealerCode)).filter(Boolean)));
  const priceMaps = await Promise.all((dealerCodes.length ? dealerCodes : ['']).map((dealerCode) => (
    getPricesFromPartMaster(partNumbers, dealerCode)
  )));
  const byPart = priceMaps[0] || new Map();
  const byDealer = new Map();
  priceMaps.forEach((prices, index) => {
    const dealerCode = dealerCodes[index] || '';
    if (!dealerCode) return;
    prices.forEach((price, partNo) => byDealer.set(`${partNo}::${dealerCode}`, price));
  });
  return { byPart, byDealer, catalogueParts: new Set(byPart.keys()) };
}

function masterForScan(scan = {}, lookup = {}) {
  const partNo = masterPartNumber(scan);
  if (!partNo) return null;
  const byPart = lookup.byPart || new Map();
  const byDealer = lookup.byDealer || new Map();
  const code = normalizeDealerCode(scan.dealerCode);
  return (code ? byDealer.get(`${partNo}::${code}`) : null) || byPart.get(partNo) || null;
}

async function dashboardProductGroupSummary({ limit = 100, q = '', filter = {} } = {}) {
  const search = String(q || '').trim();
  const regex = search ? new RegExp(escapeRegex(search), 'i') : null;
  if (!filter.dealerCode) return [];
  const partwise = await require('./report').buildPartwiseInventoryAuditReport(filter);
  const groups = new Map();
  partwise.rows.forEach((row) => {
    const productGroup = clean(row.productGroup || row.productCategory || 'OTHERS') || 'OTHERS';
    const partSubGroup = clean(row.partSubGroup || 'GENERAL') || 'GENERAL';
    if (regex && !regex.test(productGroup) && !regex.test(partSubGroup)) return;
    const key = `${productGroup}::${partSubGroup}`;
    const item = groups.get(key) || { productGroup, partSubGroup, totalScans: 0, scanCount: 0, totalQuantity: 0, qty: 0, uniqueParts: 0, totalMrpValue: 0, totalDlcValue: 0 };
    item.totalScans += Number(row.scanCount || 0);
    item.scanCount = item.totalScans;
    item.totalQuantity += Number(row.physicalQty || 0);
    item.qty = item.totalQuantity;
    item.uniqueParts += 1;
    item.totalDlcValue += Number(row.actualStockValue || row.physicalValueOnDlc || 0);
    item.totalMrpValue += Number(row.actualMrpValue || row.physicalValueOnMrp || 0);
    groups.set(key, item);
  });
  const rows = Array.from(groups.values()).map((row) => ({ ...row, totalMrpValue: money(row.totalMrpValue), totalDlcValue: money(row.totalDlcValue) }))
    .sort((a, b) => Number(b.totalQuantity || 0) - Number(a.totalQuantity || 0) || String(a.productGroup).localeCompare(String(b.productGroup)) || String(a.partSubGroup).localeCompare(String(b.partSubGroup)));
  return limit && Number(limit) > 0 ? rows.slice(0, Math.min(Number(limit), 5000)) : rows;
}

async function dashboardProductGroupDetails({ productGroup = '', partSubGroup = '', filter = {} } = {}) {
  const group = String(productGroup || 'OTHERS').trim() || 'OTHERS';
  const subGroup = String(partSubGroup || 'GENERAL').trim() || 'GENERAL';
  if (!filter.dealerCode) return { productGroup: group, partSubGroup: subGroup, rows: [], totals: { partCount: 0, totalQty: 0, totalDlcValue: 0, totalMrpValue: 0 } };
  const partwise = await require('./report').buildPartwiseInventoryAuditReport(filter);
  const rows = partwise.rows.filter((row) => {
    const productGroupText = clean(row.productGroup || row.productCategory || 'OTHERS') || 'OTHERS';
    const partSubGroupText = clean(row.partSubGroup || 'GENERAL') || 'GENERAL';
    return new RegExp(`^${escapeRegex(group)}$`, 'i').test(productGroupText) && new RegExp(`^${escapeRegex(subGroup)}$`, 'i').test(partSubGroupText);
  }).map((row) => ({
    partNumber: row.partNumber,
    partDescription: row.partDescription || '',
    qty: Number(row.physicalQty || 0),
    binLocation: row.binLocations || '',
    dlc: Number(row.dlc || 0),
    dlcTotal: Number(row.actualStockValue || row.physicalValueOnDlc || 0),
    mrp: Number(row.mrp || 0),
    mrpTotal: Number(row.actualMrpValue || row.physicalValueOnMrp || 0),
    scanCount: Number(row.scanCount || 0)
  })).sort((a, b) => String(a.partNumber).localeCompare(String(b.partNumber)) || String(a.binLocation).localeCompare(String(b.binLocation)));
  return {
    productGroup: group,
    partSubGroup: subGroup,
    rows,
    totals: {
      partCount: rows.length,
      totalQty: rows.reduce((sum, row) => sum + Number(row.qty || 0), 0),
      totalDlcValue: money(rows.reduce((sum, row) => sum + Number(row.dlcTotal || 0), 0)),
      totalMrpValue: money(rows.reduce((sum, row) => sum + Number(row.mrpTotal || 0), 0))
    }
  };
}

async function logDuplicateScan(input = {}, existing = {}, reason = 'Duplicate scan skipped') {
  try {
    const raw = rawIdentity(input) || rawIdentity(existing);
    const now = new Date();
    const upiCode = inventoryUpiCode(input) || inventoryUpiCode(existing);
    const existingStatus = String(existing.scanStatus || existing.status || existing.syncStatus || '').trim();
    const duplicateCount = upiCode
      ? await DuplicateScanLog.countDocuments({
        dealerCode: normalizeDealerCode(input.dealerCode || existing.dealerCode || ''),
        auditId: String(input.auditId || existing.auditId || '').trim(),
        upiCode
      })
      : 0;
    await DuplicateScanLog.create({
      scanId: String(input.scanId || input.uniqueScanId || ''),
      uniqueScanId: String(input.uniqueScanId || input.scanId || ''),
      qrFingerprint: String(input.qrFingerprint || ''),
      existingScanId: String(existing.scanId || existing.uniqueScanId || existing._id || ''),
      partNumber: normalizePartNumber(input.partNumber || input.part || existing.partNumber || existing.part || ''),
      dealerCode: normalizeDealerCode(input.dealerCode || existing.dealerCode || ''),
      auditId: String(input.auditId || existing.auditId || ''),
      upiCode,
      binLocation: String(input.binLocation || input.bin || existing.binLocation || existing.bin || '').trim().toUpperCase(),
      scanType: upper(input.scanType || input.type || existing.scanType || existing.type || ''),
      movementType: inventoryMovementType(input || existing),
      existingStatus,
      duplicateCount: duplicateCount + 1,
      lastDuplicateTime: now,
      deviceId: String(input.deviceId || existing.deviceId || ''),
      deviceName: String(input.deviceName || existing.deviceName || ''),
      userId: String(input.userId || existing.userId || ''),
      userName: String(input.userName || input.staffName || input.loginId || existing.userName || existing.staffName || ''),
      role: String(input.role || existing.role || '').trim().toLowerCase(),
      loginId: String(input.loginId || existing.loginId || ''),
      rawScan: raw,
      rawBarcode: raw,
      rawQR: raw,
      rawUpi: raw,
      firstScannedBy: String(existing.userName || existing.staffName || existing.loginId || existing.userId || ''),
      firstScanTime: existing.timestamp || existing.createdAt,
      firstDeviceId: String(existing.deviceId || ''),
      firstDeviceName: String(existing.deviceName || ''),
      firstBin: String(existing.binLocation || existing.bin || '').trim().toUpperCase(),
      duplicateScannedBy: String(input.userName || input.staffName || input.loginId || input.userId || ''),
      duplicateScanTime: now,
      duplicateDeviceId: String(input.deviceId || ''),
      duplicateDeviceName: String(input.deviceName || ''),
      duplicateBin: String(input.binLocation || input.bin || '').trim().toUpperCase(),
      source: String(input.source || existing.source || '').trim().toLowerCase(),
      reason,
      timestamp: now
    });
  } catch (error) {
    console.error('[DUPLICATE SCAN LOG] failed', error.message);
  }
}

function publicScan(scan = {}) {
  const parsed = parseRawScan(scanRawText(scan));
  const partNumber = normalizePartNumber(scan.partNumber || scan.part || scan.normalizedPartNumber || parsed.part || '');
  const qty = numberValue(scan.qty !== undefined ? scan.qty : scan.quantity !== undefined ? scan.quantity : parsed.qty, 0);
  const rawScan = scanRawText(scan);
  const syncStatus = normalizedSyncStatus(scan);
  const labels = sourceLabels(scan);
  const valued = decorateScanValue({
    ...scan,
    rawScan,
    rawScanString: rawScan,
    qty,
    quantity: qty
  });
  const mrp = numberValue(valued.valuationMRP, 0);
  return {
    ...valued,
    scanId: scan.scanId || scan.uniqueScanId || String(scan._id || ''),
    uniqueScanId: scan.uniqueScanId || scan.scanId || String(scan._id || ''),
    qrFingerprint: scan.qrFingerprint || '',
    syncKey: scan.syncKey || '',
    upiCode: scan.upiCode || scan.upiNo || scan.upiId || '',
    upiId: scan.upiId || '',
    upiNo: scan.upiNo || scan.upiCode || scan.upiId || '',
    rawUpi: rawScan,
    rawScan,
    rawScanString: rawScan,
    partNumber,
    part: partNumber,
    normalizedPartNumber: scan.normalizedPartNumber || partNumber,
    partName: scan.partName || '',
    partDescription: scan.partDescription || scan.partName || '',
    category: canonicalizePartCategory(scan.productCategory || ''),
    productCategory: canonicalizePartCategory(scan.productCategory || ''),
    productGroup: scan.productGroup || '',
    partSubGroup: scan.partSubGroup || '',
    qty,
    quantity: qty,
    mrp,
    currentCatalogueDLC: numberValue(valued.currentCatalogueDLC || valued.dlc, 0),
    dlc: numberValue(valued.currentCatalogueDLC || valued.dlc, 0),
    scanMRP: valued.scanMRP || 0,
    manualMRP: valued.manualMRP || 0,
    valuationMRP: mrp,
    valuationSource: valued.valuationSource || '',
    finalInventoryValue: valued.finalInventoryValue || 0,
    scanType: scan.scanType || scan.type || '',
    type: scan.scanType || scan.type || '',
    dealerCode: scan.dealerCode || '',
    dealerName: scan.dealerName || '',
    auditId: scan.auditId || '',
    binLocation: scan.binLocation || scan.bin || '',
    bin: scan.binLocation || scan.bin || '',
    autoDetectedBin: Boolean(scan.autoDetectedBin),
    binSelectionMode: scan.binSelectionMode || '',
    regdNo: scan.regdNo || '',
    jobCardNo: scan.jobCardNo || '',
    isFitted: Boolean(scan.isFitted || (scan.scanType || scan.type) === 'FITTED'),
    fittedQty: numberValue(scan.fittedQty !== undefined ? scan.fittedQty : ((scan.scanType || scan.type) === 'FITTED' ? qty : 0), 0),
    fittedLocation: scan.fittedLocation || ((scan.scanType || scan.type) === 'FITTED' || scan.isFitted ? 'VEHICLE' : ''),
    status: scan.status || ((scan.scanType || scan.type) === 'FITTED' || scan.isFitted ? 'FITTED_PENDING' : ''),
    fittedStatus: scan.fittedStatus || ((scan.scanType || scan.type) === 'FITTED' ? fittedStock.fittedStatus(scan) : ''),
    billedAt: scan.billedAt || null,
    returnedAt: scan.returnedAt || null,
    returnedToBin: scan.returnedToBin || '',
    sourceFittedScanId: scan.sourceFittedScanId || '',
    stockDeductedFromBin: scan.stockDeductedFromBin || '',
    deviceId: scan.deviceId || '',
    deviceName: scan.deviceName || '',
    userId: scan.userId || '',
    userName: scan.userName || scan.staffName || scan.loginId || '',
    role: scan.role || '',
    movementType: scan.movementType || inventoryMovementType(scan),
    activeInventory: scan.activeInventory !== undefined ? Boolean(scan.activeInventory) : inventoryActiveState(scan),
    remainingQty: remainingQtyValue(scan),
    scanStatus: scan.scanStatus || (scan.scanType === 'OUTWARD' || scan.type === 'OUTWARD' ? 'OUTWARD_DONE' : 'ACCEPTED'),
    syncStatus,
    synced: syncStatus === 'synced' || scan.synced === true,
    isSynced: syncStatus === 'synced' || scan.isSynced === true,
    timestamp: scan.timestamp || scan.scanTime || scan.createdAt,
    scanTime: scan.scanTime || scan.timestamp || scan.createdAt,
    createdAt: scan.createdAt,
    source: scan.source || 'server',
    isDeleted: scan.isDeleted === true,
    deletedAt: scan.deletedAt || null,
    deletedBy: scan.deletedBy || '',
    deleteReason: scan.deleteReason || '',
    lastModifiedBy: scan.lastModifiedBy || '',
    lastModifiedAt: scan.lastModifiedAt || null,
    createdBy: scan.createdBy || scan.userId || '',
    createdByUsername: scan.createdByUsername || scan.loginId || scan.username || '',
    createdByName: scan.createdByName || scan.userName || scan.staffName || '',
    createdByRole: scan.createdByRole || scan.role || '',
    entryMode: labels.entryMode,
    entryChannel: labels.entryChannel,
    scanSourceLabel: labels.scanSourceLabel
  };
}

function publicScanWithMaster(record = {}, masterLookup = {}) {
  const scan = publicScan(record);
  const master = masterForScan(scan, masterLookup) || null;
  if (!master) {
    const fallbackCategory = canonicalizePartCategory(scan.productCategory || scan.category || '');
    const fallbackMrp = numberValue(scan.displayMRP ?? scan.currentCatalogueMRP ?? scan.valuationMRP ?? scan.mrp ?? 0, 0);
    const fallbackDlc = numberValue(scan.currentCatalogueDLC ?? scan.dlc ?? 0, 0);
    return {
      ...scan,
      category: fallbackCategory,
      productCategory: fallbackCategory,
      currentCatalogueMRP: fallbackMrp,
      currentCatalogueDLC: fallbackDlc,
      displayMRP: fallbackMrp,
      mrp: fallbackMrp,
      scanMRP: numberValue(scan.scanMRP ?? 0, 0),
      manualMRP: numberValue(scan.manualMRP ?? 0, 0),
      valuationMRP: fallbackMrp,
      finalMRP: fallbackMrp,
      finalInventoryValue: Number(scan.finalInventoryValue ?? 0),
      dlc: fallbackDlc,
      valuationSource: 'PART_MASTER_PRICE_MISSING',
      _masterLookupComplete: true,
      masterFound: false,
      masterMatch: false,
      isMasterMatched: false
    };
  }
  const saved = scanWithSavedAuditPrice(scan, master);
  const masterCategory = resolveCategoryFromMaster(master);
  return {
    ...saved,
    partName: master.partName || master.partDescription || scan.partName || scan.partDescription || '',
    partDescription: master.partDescription || master.partName || scan.partDescription || scan.partName || '',
    category: masterCategory,
    productCategory: masterCategory,
    productGroup: master.productGroup || master.partGroup || '',
    partSubGroup: master.partSubGroup || master.productSubGroup || '',
    model: master.model || '',
    year: master.year || master.manufacturingYear || '',
    manufacturingYear: master.manufacturingYear || master.year || '',
    _masterLookupComplete: true,
    masterFound: true,
    masterMatch: true,
    isMasterMatched: true
  };
}

function scanIdentityScope(filter = {}, dealerCode = '', auditId = '') {
  const dealer = normalizeDealerCode(dealerCode);
  const audit = String(auditId || '').trim();
  if (dealer) filter.dealerCode = dealer;
  if (audit) filter.auditId = audit;
  return filter;
}

function inboundAcceptedFilter(raw, dealerCode = '', auditId = '') {
  return scanIdentityScope({
    scanType: 'INWARD',
    scanStatus: { $in: ['ACCEPTED', 'SUPERVISOR_APPROVED'] },
    $or: [
      { rawScan: raw },
      { rawScanString: raw },
      { rawBarcode: raw },
      { rawQR: raw },
      { rawUpi: raw },
      { upiNo: upper(raw) },
      { upiId: raw }
    ]
  }, dealerCode, auditId);
}

function outwardDoneFilter(raw, dealerCode = '', auditId = '') {
  return scanIdentityScope({
    scanType: 'OUTWARD',
    scanStatus: 'OUTWARD_DONE',
    $or: [
      { rawScan: raw },
      { rawScanString: raw },
      { rawBarcode: raw },
      { rawQR: raw },
      { rawUpi: raw },
      { upiNo: upper(raw) },
      { upiId: raw }
    ]
  }, dealerCode, auditId);
}

function roleScanError(role, scanType) {
  void scanType;
  const value = auth.normalizeRole(role, '');
  return auth.ROLES.includes(value) ? '' : 'Authenticated scan role is required.';
}

function isWebServerSavedScan(scan = {}) {
  const deviceId = String(scan.deviceId || '').trim().toUpperCase();
  const scanMode = String(scan.scanMode || scan.source || scan.scanSource || '').trim().toLowerCase();
  return deviceId.startsWith('WEB-') || ['barcode/web scan', 'web scan', 'barcode', 'manual', 'scanner', 'bluetooth_scanner', 'bluetooth scanner', 'api'].includes(scanMode);
}

function normalizedSyncStatus(scan = {}) {
  const explicit = String(scan.syncStatus || '').trim().toLowerCase();
  if (scan.isDeleted === true || explicit === 'deleted') return 'deleted';
  if (['failed', 'rejected', 'duplicate'].includes(explicit)) return explicit;
  if (explicit === 'synced' || scan.synced === true || scan.isSynced === true || isWebServerSavedScan(scan)) return 'synced';
  return 'pending';
}

function stockQtyExpression() {
  const qty = {
    $convert: {
      input: { $ifNull: ['$qty', { $ifNull: ['$quantity', 0] }] },
      to: 'double',
      onError: 0,
      onNull: 0
    }
  };
  const type = { $toUpper: { $toString: { $ifNull: ['$scanType', { $ifNull: ['$type', ''] }] } } };
  return {
    $switch: {
      branches: [
        { case: { $eq: [type, 'INWARD'] }, then: { $abs: qty } },
        { case: { $in: [type, ['OUTWARD', 'FITTED', 'DAMAGE']] }, then: { $multiply: [{ $abs: qty }, -1] } },
        { case: { $eq: [type, 'VERIFICATION'] }, then: 0 }
      ],
      default: 0
    }
  };
}

function inwardQtyExpression() {
  const qty = {
    $convert: {
      input: { $ifNull: ['$qty', { $ifNull: ['$quantity', 0] }] },
      to: 'double',
      onError: 0,
      onNull: 0
    }
  };
  const type = { $toUpper: { $toString: { $ifNull: ['$scanType', { $ifNull: ['$type', ''] }] } } };
  return {
    $cond: [
      { $eq: [type, 'INWARD'] },
      { $abs: qty },
      0
    ]
  };
}

function stockQty(scan = {}) {
  return stockMovementQuantity(scan);
}

function inwardQty(scan = {}) {
  return ['INWARD', 'FITTED_RETURN'].includes(upper(scan.scanType || scan.type))
    ? Math.abs(numberValue(scan.qty !== undefined ? scan.qty : scan.quantity, 0))
    : 0;
}

function manualDuplicatePayload(existing = {}, requestedQty = 1) {
  const partNumber = normalizePartNumber(existing.normalizedPartNumber || existing.partNumber || existing.part || '');
  const binLocation = upper(existing.binLocation || existing.bin || '');
  const existingQty = numberValue(existing.qty !== undefined ? existing.qty : existing.quantity, 0);
  const addQty = Math.abs(numberValue(requestedQty, 1));
  return {
    manualDuplicate: true,
    partNumber,
    binLocation,
    existingQty,
    requestedQty: addQty,
    message: `Part ${partNumber} is already available in bin ${binLocation}. Current quantity: ${existingQty}. Do you want to add ${addQty} more?`
  };
}

function editedScanRemainingQty(scan, qty, scanType) {
  if (scanType !== 'INWARD') return 0;
  if (normalizeScanType(scan.scanType || scan.type) !== 'INWARD') return qty;
  const usedQty = Math.max(0, numberValue(scan.qty ?? scan.quantity, 0) - remainingQtyValue(scan));
  if (qty < usedQty) {
    const error = new Error('Quantity cannot be less than stock already used. Reverse the dependent activity first.');
    error.status = 409;
    throw error;
  }
  return qty - usedQty;
}

async function addManualQuantity(existing = {}, input = {}, req) {
  if (!req || !req.user) return { error: 'Authentication required.' };
  const addQty = Math.abs(numberValue(firstValue(input, ['qty', 'quantity', 'count']), 0));
  if (!(addQty > 0)) return { error: 'Quantity to add must be greater than zero.' };
  const requestId = clean(input.manualAddRequestId || input.uniqueScanId || input.scanId || input.clientScanId || input.syncKey || '');
  if (!requestId) return { error: 'Manual quantity update request ID is required.' };
  const partNumber = normalizePartNumber(existing.normalizedPartNumber || existing.partNumber || existing.part || input.partNumber || input.part || '');
  if (upper(existing.scanType || existing.type) !== 'INWARD' || upiCodeValue(existing)) {
    return { error: 'Manual quantity can only be added to an inward part-only scan.' };
  }
  const masterPrice = await getPriceFromPartMaster(partNumber, existing.dealerCode || input.dealerCode).catch(() => null);

  const now = new Date();
  const currentQtyExpression = {
    $convert: {
      input: { $ifNull: ['$qty', { $ifNull: ['$quantity', 0] }] },
      to: 'double',
      onError: 0,
      onNull: 0
    }
  };
  const nextQtyExpression = { $add: [currentQtyExpression, addQty] };
  const nextRemainingExpression = { $add: [{
    $convert: { input: { $ifNull: ['$remainingQty', { $ifNull: ['$qty', '$quantity'] }] }, to: 'double', onError: 0, onNull: 0 }
  }, addQty] };
  let before = await Inventory.findById(existing._id).lean();
  if (!before) return { error: 'Existing manual scan record was not found.' };
  if (before.isDeleted === true) return { error: 'Deleted scans must be restored before quantity can be changed.' };
  const priceFields = masterPriceMissing(masterPrice)
    ? {}
    : masterPriceScanFields(masterPrice, 0);
  const masterMrp = numberValue(priceFields.valuationMRP ?? before.valuationMRP ?? before.currentCatalogueMRP ?? before.mrp, 0);
  let updated = null;
  let alreadyApplied = before.lastManualAddRequestId === requestId;
  if (!alreadyApplied) {
    try {
      updated = await scanModification.updateScan(before, [{
        $set: {
          part: partNumber,
          partNumber,
          normalizedPartNumber: partNumber,
          qty: nextQtyExpression,
          quantity: nextQtyExpression,
          remainingQty: nextRemainingExpression,
          activeInventory: true,
          ...priceFields,
          finalInventoryValue: { $multiply: [nextQtyExpression, masterMrp] },
          lastManualAddRequestId: requestId,
          lastManualMergedAt: now,
          syncStatus: 'synced',
          synced: true,
          isSynced: true
        }
      }], req, {
        action: 'UPDATE',
        inwardQuantityAddition: true,
        filter: { lastManualAddRequestId: { $ne: requestId } },
        reason: input.reason || input.smartBinReason || 'Manual quantity addition',
        remarks: input.remarks
      });
    } catch (error) {
      if (error.status !== 404) throw error;
      before = await Inventory.findById(existing._id).lean();
      alreadyApplied = Boolean(before && before.lastManualAddRequestId === requestId);
      if (!alreadyApplied) throw error;
    }
  }
  if (!updated) updated = alreadyApplied ? before : await Inventory.findById(existing._id).lean();
  if (!updated) return { error: 'Existing manual scan record was not found.' };

  const actor = req.user || {};
  if (!alreadyApplied) {
    await AuditLog.create({
      eventType: 'scan.manual.quantity.added',
      module: 'inventory',
      severity: 'info',
      message: `Manual quantity added for ${updated.partNumber || updated.part}`,
      actorId: String(actor.id || actor._id || actor.username || actor.email || ''),
      actorName: String(actor.name || actor.username || actor.email || ''),
      actorRole: String(actor.role || ''),
      deviceId: String(input.deviceId || updated.deviceId || ''),
      ipAddress: req.ip || '',
      userAgent: req.headers['user-agent'] || '',
      dealerCode: updated.dealerCode || '',
      auditId: updated.auditId || '',
      scanId: updated.scanId || updated.uniqueScanId || String(updated._id),
      partNumber: updated.partNumber || updated.part || '',
      metadata: {
        added_quantity: addQty,
        new_quantity: numberValue(updated.qty !== undefined ? updated.qty : updated.quantity, 0),
        bin_location: updated.binLocation || updated.bin || '',
        request_id: requestId,
        updated_at: now
      }
    }).catch(() => undefined);
  }

  const publicRow = publicScan(updated);
  await recordPartBinLocationFromScan(updated).catch(() => undefined);
  invalidateInventoryCaches(scanDashboardScope(publicRow), ['price']);
  if (req.io && !alreadyApplied) {
    req.io.emit('scan:saved', publicRow);
    req.io.emit('inventory:update', { reason: 'manual-quantity-added', scan: publicRow, dealerCode: publicRow.dealerCode || '', auditId: publicRow.auditId || '', at: now });
    req.io.emit('reports:update', { reason: 'manual-quantity-added', scan: publicRow, dealerCode: publicRow.dealerCode || '', auditId: publicRow.auditId || '', at: now });
    req.io.emit('stats:update');
  }
  return { updated: publicRow, alreadyApplied, addQty };
}

async function updateFittedScanQuantity(existing = {}, addQty = 1, req) {
  if (fittedStock.fittedStatus(existing) !== 'FITTED_PENDING') {
    const error = new Error(`Cannot add quantity to a fitted part marked ${fittedStock.fittedStatus(existing)}.`);
    error.status = 409;
    throw error;
  }
  const quantity = Math.abs(numberValue(addQty, 1));
  if (!(quantity > 0)) {
    const error = new Error('Quantity to add must be greater than zero.');
    error.status = 400;
    throw error;
  }
  const updated = await scanModification.updateScan(existing, {
    $inc: { qty: quantity, quantity, fittedQty: quantity },
    $set: {
      fittedLocation: 'VEHICLE',
      status: 'FITTED_PENDING',
      syncStatus: 'synced',
      synced: true,
      isSynced: true
    }
  }, req, {
    action: 'UPDATE',
    reason: req.body?.reason,
    remarks: req.body?.remarks
  });
  return updated;
}

function partStockMatch({ dealerCode = '', auditId = '', partNumber = '', rawScan = '' } = {}) {
  const dealer = normalizeDealerCode(dealerCode);
  const audit = clean(auditId);
  const part = normalizePartNumber(partNumber);
  const raw = clean(rawScan);
  const rawUpper = upper(raw);
  const identityTerms = [];
  if (part) identityTerms.push({ normalizedPartNumber: part }, { partNumber: part }, { part });
  if (raw) {
    identityTerms.push(
      { rawScan: raw },
      { rawScanString: raw },
      { rawBarcode: raw },
      { rawQR: raw },
      { rawUpi: raw },
      { upiNo: rawUpper },
      { upiId: raw }
    );
  }
  const match = {
    scanStatus: { $in: acceptedStatuses() },
    syncStatus: 'synced',
    isDuplicate: { $ne: true },
    isDeleted: { $ne: true },
    deletedAt: null,
    $and: [nonVerificationScanClause()]
  };
  if (dealer) match.dealerCode = dealer;
  if (audit) match.auditId = audit;
  if (identityTerms.length) match.$and.push({ $or: identityTerms });
  return match;
}

async function availableInwardStock(input = {}) {
  const match = partStockMatch(input);
  if (!match.$and || !match.$and.some((clause) => clause.$or)) return { availableQty: 0, inwardQty: 0, bins: [] };
  const scans = uniqueReportScans(await Inventory.find(match).sort({ timestamp: 1, createdAt: 1 }).lean());
  const byBin = new Map();
  scans.forEach((scan) => {
    const bin = upper(scan.binLocation || scan.bin);
    if (!bin) return;
    const row = byBin.get(bin) || { _id: bin, availableQty: 0, inwardQty: 0, oldestScanTime: scan.timestamp, oldestCreatedAt: scan.createdAt };
    row.availableQty += stockQty(scan);
    row.inwardQty += inwardQty(scan);
    if (new Date(scan.timestamp || scan.createdAt || 0) < new Date(row.oldestScanTime || row.oldestCreatedAt || 0)) {
      row.oldestScanTime = scan.timestamp;
      row.oldestCreatedAt = scan.createdAt;
    }
    byBin.set(bin, row);
  });
  const rows = Array.from(byBin.values())
    .filter((row) => row.inwardQty > 0 && row.availableQty > 0)
    .sort((a, b) => new Date(a.oldestScanTime || a.oldestCreatedAt || 0) - new Date(b.oldestScanTime || b.oldestCreatedAt || 0) || String(a._id).localeCompare(String(b._id), undefined, { numeric: true, sensitivity: 'base' }));
  return {
    availableQty: rows.reduce((sum, row) => sum + Number(row.availableQty || 0), 0),
    inwardQty: rows.reduce((sum, row) => sum + Number(row.inwardQty || 0), 0),
    bins: rows.map((row) => ({
      binLocation: upper(row._id),
      availableQty: Number(row.availableQty || 0),
      inwardQty: Number(row.inwardQty || 0),
      oldestScanTime: row.oldestScanTime,
      oldestCreatedAt: row.oldestCreatedAt
    })).filter((row) => row.binLocation)
  };
}

function buildScanHistoryOutwardMovement(scan, quantity, actor = {}, now = new Date()) {
  const partNumber = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part || '');
  const binLocation = upper(scan.binLocation || scan.bin || '');
  const uniqueScanId = randomUUID();
  const unitMrp = numberValue(scan.valuationMRP ?? scan.currentCatalogueMRP ?? scan.mrp, 0);
  const unitDlc = numberValue(scan.currentCatalogueDLC ?? scan.dlc, 0);
  const actorName = clean(actor.name || actor.username || actor.email || actor.id || '');
  return {
    uniqueScanId,
    scanId: uniqueScanId,
    syncKey: randomUUID(),
    part: partNumber,
    partNumber,
    normalizedPartNumber: partNumber,
    partName: scan.partName || scan.partDescription || '',
    partDescription: scan.partDescription || scan.partName || '',
    category: scan.category || scan.productCategory || '',
    productCategory: scan.productCategory || scan.category || '',
    productGroup: scan.productGroup || '',
    partSubGroup: scan.partSubGroup || '',
    qty: quantity,
    quantity,
    masterFound: true,
    masterMatch: true,
    isMasterMatched: true,
    mrp: unitMrp,
    valuationMRP: unitMrp,
    currentCatalogueMRP: unitMrp,
    dlc: unitDlc,
    currentCatalogueDLC: unitDlc,
    finalInventoryValue: quantity * unitMrp,
    scanType: 'OUTWARD',
    type: 'OUTWARD',
    movementType: 'OUTWARD',
    dealerCode: normalizeDealerCode(scan.dealerCode),
    dealerName: scan.dealerName || '',
    auditId: clean(scan.auditId),
    bin: binLocation,
    binLocation,
    sourceBin: binLocation,
    stockDeductedFromBin: binLocation,
    sourceLocationType: 'BIN',
    currentBin: '',
    currentLocationType: 'OUTWARD',
    upiId: '',
    upiCode: '',
    upiNo: '',
    rawScan: '',
    rawScanString: '',
    rawBarcode: '',
    rawQR: '',
    rawUpi: '',
    rawUpiHash: '',
    globalUpiKey: '',
    activeInventory: false,
    remainingQty: 0,
    scanStatus: 'OUTWARD_DONE',
    syncStatus: 'synced',
    synced: true,
    isSynced: true,
    source: 'manual',
    scanMode: 'Scan History Outward',
    deviceId: 'WEB-SCAN-HISTORY-OUTWARD',
    deviceName: 'Scan History',
    userId: String(actor.id || actor._id || ''),
    userName: actorName,
    staffName: actorName,
    role: String(actor.role || 'admin'),
    sourceScanId: String(scan._id || scan.uniqueScanId || scan.scanId || ''),
    remarks: 'Part sold; marked outward from Scan History.',
    timestamp: now,
    scanTime: now,
    createdAt: now,
    createdBy: String(actor.id || actor._id || actor.username || actor.email || ''),
    createdByUsername: String(actor.username || actor.loginId || '').toLowerCase(),
    createdByName: actorName,
    createdByRole: String(actor.role || 'admin')
  };
}

async function verifyPartOnly({ rawScan = '', partNumber = '', dealerCode = '', auditId = '' } = {}) {
  const parsed = parseRawScan(rawScan || partNumber);
  const part = normalizePartNumber(partNumber || parsed.part || '');
  const stock = await availableInwardStock({
    rawScan,
    partNumber: part,
    dealerCode,
    auditId
  });
  const found = stock.availableQty > 0;
  return {
    success: true,
    verification: true,
    transactional: false,
    found,
    scanned: found,
    partNumber: part,
    rawScan,
    dealerCode: normalizeDealerCode(dealerCode),
    auditId: clean(auditId),
    availableQty: stock.availableQty,
    inwardQty: stock.inwardQty,
    bins: stock.bins,
    color: found ? 'yellow' : '',
    message: found ? VERIFICATION_FOUND_MESSAGE : VERIFICATION_NOT_FOUND_MESSAGE
  };
}

async function smartBinSuggestionForScan(input = {}) {
  const dealerCode = normalizeDealerCode(input.dealerCode || input.dealer || '');
  const partNumber = normalizePartNumber(input.partNumber || input.part || '');
  const currentBin = normalizeBinLocation(input.binLocation || input.bin || '');
  const partDescription = clean(input.partDescription || input.partName || input.description || '');
  const requestedAuditId = clean(input.auditId || '');
  const [dealer, smartBinSettings] = await Promise.all([
    dealerCode && !requestedAuditId ? Dealer.findOne({ dealerCode }).lean().catch(() => null) : null,
    smartBinSettingsRoute.readSettings
      ? smartBinSettingsRoute.readSettings().catch(() => null)
      : null
  ]);
  const auditId = requestedAuditId || clean(dealer ? dealer.currentAuditId : '');

  if (!dealerCode || !partNumber || !auditId || !currentBin) {
    return {
      dealerCode,
      auditId,
      partNumber,
      currentBin,
      existingBin: currentBin,
      newBin: currentBin,
      suggestedBin: currentBin,
      existingBins: [],
      totalQty: 0,
      existingBinCount: 0,
      sameBinExists: false,
      shouldPrompt: false,
      promptTitle: 'PART ALREADY AVAILABLE IN OTHER BIN',
      message: ''
    };
  }

  const manualInward = isManualSource(normalizeSource(input.source || input.scanSource, 'barcode'))
    && upper(input.scanType || input.type) === 'INWARD';
  const suggestion = await getPartBinLocationSuggestion({
    dealerCode,
    auditId,
    partNumber,
    binLocation: currentBin
  }, {
    // The popup and reports must agree on available quantity. Rebuild this
    // part's lightweight projection from active ledger rows so a deleted or
    // reversed transaction cannot remain as phantom bin stock.
    refresh: true,
    promptOnLastBin: manualInward,
    settings: smartBinSettings || {}
  }).catch(() => ({
    dealerCode,
    auditId,
    partNumber,
    currentBin,
    suggestedBin: currentBin,
    existingBins: [],
    totalQty: 0,
    existingBinCount: 0,
    sameBinExists: false,
    shouldPrompt: false,
    message: ''
  }));
  return {
    ...suggestion,
    dealerCode,
    auditId,
    partNumber,
    partDescription,
    currentBin,
    existingBin: clean(suggestion.existingBin || (Array.isArray(suggestion.existingBins) && suggestion.existingBins[0] && suggestion.existingBins[0].binLocation) || ''),
    newBin: clean(suggestion.newBin || currentBin || ''),
    suggestedBin: suggestion.suggestedBin || currentBin,
    smartBinEnabled: Boolean(smartBinSettings ? smartBinSettings.enabled : true),
    allowMultipleLocations: smartBinSettings && smartBinSettings.allowMultipleLocations !== undefined
      ? Boolean(smartBinSettings.allowMultipleLocations)
      : true,
    requireReason: smartBinSettings && smartBinSettings.requireReason !== undefined
      ? Boolean(smartBinSettings.requireReason)
      : true,
    maxAllowedLocationsPerPart: Number(smartBinSettings?.maxAllowedLocationsPerPart || 3),
    shouldPrompt: Boolean(suggestion.shouldPrompt),
    promptTitle: suggestion.promptTitle || 'PART ALREADY AVAILABLE IN OTHER BIN',
    message: suggestion.message || ''
  };
}

async function autoDetectOutwardBin({ dealerCode, auditId, partNumber, binLocation, quantity = 1 }) {
  const dealer = normalizeDealerCode(dealerCode);
  const part = normalizePartNumber(partNumber);
  if (!dealer || !part) return null;
  const match = {
    dealerCode: dealer,
    scanStatus: { $in: ['ACCEPTED', 'SUPERVISOR_APPROVED', 'OUTWARD_DONE'] },
    syncStatus: 'synced',
    isDuplicate: { $ne: true },
    isDeleted: { $ne: true },
    deletedAt: null,
    $or: [{ normalizedPartNumber: part }, { partNumber: part }, { part }],
    $and: [{
      $or: [
        { binLocation: { $nin: [null, ''] } },
        { bin: { $nin: [null, ''] } }
      ]
    }]
  };
  const requestedBin = upper(binLocation);
  if (requestedBin) {
    match.$and = (match.$and || []).concat([{ $or: [{ binLocation: requestedBin }, { bin: requestedBin }] }]);
  }
  if (auditId) match.auditId = String(auditId).trim();
  const scans = uniqueReportScans(await Inventory.find(match).sort({ timestamp: 1, createdAt: 1 }).lean());
  const byBin = new Map();
  const requiredQty = Math.abs(numberValue(quantity, 1));
  scans.forEach((scan) => {
    // Deductions carry their original source bin in stockDeductedFromBin.
    // Always use that value so a movement cannot reduce another physical bin.
    const bin = upper(scan.stockDeductedFromBin || scan.sourceBin || scan.binLocation || scan.bin);
    if (!bin || ['NULL', 'UNDEFINED'].includes(bin)) return;
    const row = byBin.get(bin) || { _id: bin, availableQty: 0, inwardQty: 0, oldestScanTime: scan.timestamp, oldestCreatedAt: scan.createdAt };
    row.availableQty += stockQty(scan);
    row.inwardQty += inwardQty(scan);
    if (new Date(scan.timestamp || scan.createdAt || 0) < new Date(row.oldestScanTime || row.oldestCreatedAt || 0)) {
      row.oldestScanTime = scan.timestamp;
      row.oldestCreatedAt = scan.createdAt;
    }
    byBin.set(bin, row);
  });
  const rows = Array.from(byBin.values()).filter((row) => row.inwardQty > 0 && row.availableQty >= requiredQty);
  if (!rows.length) return null;
  const binCodes = rows.map((row) => upper(row._id)).filter(Boolean);
  const bins = await Bin.find({ dealerCode: dealer, binCode: { $in: binCodes } }).lean().catch(() => []);
  const priorityByBin = new Map(bins.map((bin) => [
    upper(bin.binCode),
    Number(bin.priority ?? bin.binPriority ?? bin.sequence ?? bin.sortOrder ?? Number.MAX_SAFE_INTEGER)
  ]));
  rows.sort((a, b) => {
    const priorityA = priorityByBin.get(upper(a._id)) ?? Number.MAX_SAFE_INTEGER;
    const priorityB = priorityByBin.get(upper(b._id)) ?? Number.MAX_SAFE_INTEGER;
    if (priorityA !== priorityB) return priorityA - priorityB;
    return new Date(a.oldestScanTime || a.oldestCreatedAt || 0) - new Date(b.oldestScanTime || b.oldestCreatedAt || 0)
      || String(a._id).localeCompare(String(b._id), undefined, { numeric: true, sensitivity: 'base' });
  });
  return { binLocation: upper(rows[0]._id), availableQty: Number(rows[0].availableQty || 0) };
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scanHistoryPartClause(value, { exactPart = true } = {}) {
  const text = upper(value);
  const normalizedPart = normalizePartNumber(text);
  const partNumberLookup = /^(?=.*[0-9])[A-Z0-9._/-]+$/i.test(text) && normalizedPart.length >= 6;
  if (partNumberLookup && exactPart) {
    return {
      $or: [
        { normalizedPartNumber: normalizedPart },
        { partNumber: normalizedPart },
        { part: normalizedPart }
      ]
    };
  }
  const partRegex = { $regex: escapeRegex(text), $options: 'i' };
  return {
    $or: [
      { part: partRegex },
      { partNumber: partRegex },
      { normalizedPartNumber: partRegex },
      { rawScan: partRegex },
      { rawScanString: partRegex },
      { rawUpi: partRegex }
    ]
  };
}

function applyScanVisibility(req, filter = {}) {
  // Dealer authorization is enforced by requireAuth before this handler.
  // An Audit User may review the complete history for assigned dealers.
  void req;
  return filter;
}

async function repairParsedFields(records = []) {
  const operations = [];
  for (const record of records) {
    const parsed = parseRawScan(scanRawText(record));
    const partNumber = normalizePartNumber(record.partNumber || record.part || record.normalizedPartNumber || parsed.part || '');
    const qty = numberValue(record.qty !== undefined ? record.qty : record.quantity !== undefined ? record.quantity : parsed.qty, 0);
    const patch = {};
    if (partNumber && (!record.partNumber || !record.part || !record.normalizedPartNumber)) {
      patch.part = partNumber;
      patch.partNumber = partNumber;
      patch.normalizedPartNumber = partNumber;
    }
    if ((record.qty === undefined || record.qty === null || Number(record.qty) === 0) && qty) patch.qty = qty;
    if ((record.quantity === undefined || record.quantity === null || Number(record.quantity) === 0) && qty) patch.quantity = qty;
    const masterPrice = partNumber ? await getMasterPrice(partNumber, record.dealerCode, null).catch(() => null) : null;
    if (!masterPriceMissing(masterPrice)) {
      Object.assign(patch, valuationFields({ masterPrice, qty }));
      patch.category = masterPrice ? masterPrice.category : patch.category;
      patch.productCategory = masterPrice ? masterPrice.category : patch.productCategory;
    }
    if (Object.keys(patch).length && record._id) operations.push({ updateOne: { filter: { _id: record._id }, update: { $set: patch } } });
  }
  if (operations.length) await Inventory.bulkWrite(operations, { ordered: false });
}

async function emitScanUpdate(req, savedScan) {
  const io = req.io || req.app.get('io');
  if (!io) return;
  const plainScan = publicScan(savedScan.toObject ? savedScan.toObject() : savedScan);
  const dashboardFilter = scanDashboardScope(plainScan);
  invalidateInventoryCaches(dashboardFilter);
  io.emit('scan:new', plainScan);
  io.emit('scan:saved', plainScan);
  io.emit('scanner:activity', {
    deviceId: plainScan.deviceId || '',
    deviceName: plainScan.deviceName || '',
    partNumber: plainScan.partNumber || plainScan.part || '',
    scanId: plainScan.scanId || plainScan.uniqueScanId || '',
    scanType: plainScan.scanType || plainScan.type || '',
    timestamp: plainScan.timestamp || new Date()
  });
  queueRealtimeDashboardUpdate(io, dashboardFilter, plainScan);
  const scannerManager = req.app.get('scannerManager');
  if (scannerManager) scannerManager.recordScanActivity(plainScan).catch((error) => console.warn('Scanner activity update failed:', error.message));
}

function realtimeDashboardKey(filter = {}) {
  return `${filter.dealerCode || ''}|${filter.auditId || ''}`;
}

function queueRealtimeDashboardUpdate(io, dashboardFilter = {}, plainScan = {}) {
  const key = realtimeDashboardKey(dashboardFilter);
  const entry = realtimeDashboardTimers.get(key) || {
    count: 0,
    latestScan: null,
    timer: null
  };
  entry.count += 1;
  entry.latestScan = plainScan || entry.latestScan;
  clearTimeout(entry.timer);
  entry.timer = setTimeout(async () => {
    realtimeDashboardTimers.delete(key);
    try {
      const realtimePayload = {
        source: 'inventory-api',
        scans: entry.latestScan ? [entry.latestScan] : [],
        count: entry.count,
        at: new Date(),
        dealerCode: dashboardFilter.dealerCode || '',
        auditId: dashboardFilter.auditId || ''
      };
      io.emit('reports:update', realtimePayload);
      io.emit('warehouse:feed', realtimePayload);
    } catch (error) {
      console.warn('[MANUAL SCAN] realtime dashboard update failed', error.message);
    }
  }, REALTIME_SCAN_REFRESH_DELAY_MS);
  realtimeDashboardTimers.set(key, entry);
}

async function cleanupTestScans(req, res) {
  try {
    const result = await scanModification.softDeleteScans(testScanClause(), req, {
      reason: req.body?.reason || 'Test data cleanup',
      remarks: req.body?.remarks || 'Removed test rows from live inventory.'
    });
    res.json({ success: true, deletedCount: result.deletedCount || 0 });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
}

async function validateScan(payload, master) {
  const warnings = [];

  if (!master) {
    warnings.push(INVALID_PART_MESSAGE);
  } else {
    if (!master.activeStatus) warnings.push('Inactive part');
  }

  scanDebug('RAW_SCAN:', payload.rawScan || payload.rawScanString || '');
  scanDebug('EXTRACTED_PART:', payload.part || payload.partNumber || '');
  scanDebug('FINAL_STATUS:', !master ? 'Rejected / Not in Master' : warnings.length ? warnings.join(', ') : 'Synced');

  return warnings;
}

async function logValidationFailure(payload = {}, reason = INVALID_PART_MESSAGE, timestamp = new Date()) {
  try {
    if (upper(payload.scanType || payload.type || '') === 'VERIFICATION') return;
    const now = timestamp instanceof Date && !Number.isNaN(timestamp.getTime()) ? timestamp : new Date();
    const rawScannedValue = String(payload.rawScan || payload.rawScanString || payload.rawUpi || payload.upiNo || payload.upiId || '').trim();
    const dealerCode = normalizeDealerCode(payload.dealerCode || payload.dealer || '');
    const deviceId = String(payload.deviceId || '').trim();
    const recent = rawScannedValue ? await VerificationLog.findOne({
      found: false,
      rawScannedValue,
      dealerCode,
      deviceId,
      time: { $gte: new Date(now.getTime() - 5000) }
    }).sort({ time: -1 }) : null;
    if (recent) {
      recent.repeatCount = Number(recent.repeatCount || 1) + 1;
      recent.time = now;
      await recent.save();
      return;
    }
    await VerificationLog.create({
      partNumber: normalizePartNumber(payload.part || payload.partNumber || ''),
      extractedPartNumber: normalizePartNumber(payload.part || payload.partNumber || ''),
      rawScannedValue,
      found: false,
      dealerCode,
      deviceId,
      userId: String(payload.userId || '').trim(),
      loginId: String(payload.loginId || '').trim(),
      scannedBy: String(payload.staffName || payload.loginId || payload.userId || '').trim(),
      staffName: String(payload.staffName || '').trim(),
      scanType: upper(payload.scanType || payload.type || ''),
      source: normalizeSource(payload.source, 'manual'),
      binLocation: String(payload.binLocation || payload.bin || '').trim().toUpperCase(),
      reason: reason || INVALID_PART_MESSAGE,
      repeatCount: 1,
      time: now
    });
  } catch (error) {
    console.warn('[MANUAL SCAN] verification log write failed', error.message);
  }
}

function scanLookupFilter(scanId = '', dealerCode = '') {
  const id = String(scanId || '').trim();
  const clauses = [{ scanId: id }, { uniqueScanId: id }, { localId: id }, { rowId: id }, { id: id }];
  if (/^[a-f\d]{24}$/i.test(id)) clauses.push({ _id: id });
  const filters = [{ $or: clauses }, { isDeleted: { $ne: true } }];
  if (dealerCode && dealerCode !== 'ALL') filters.push({ dealerCode: upper(dealerCode) });
  return { $and: filters };
}

function isManualScanRecord(scan = {}) {
  const source = normalizeSource(scan.source || scan.scanSource || scan.scanMode || scan.entryMode, '');
  const text = [scan.source, scan.scanSource, scan.scanMode, scan.entryMode, scan.scanSourceLabel]
    .map((value) => String(value || '').toLowerCase())
    .join(' ');
  const rawText = scanRawText(scan);
  return isManualSource(source)
    || /\bmanual\b/.test(text)
    || /^MANUAL:/i.test(rawText)
    || /MANUAL_ENTERED_MRP/i.test(String(scan.valuationSource || ''))
    || numberValue(scan.manualMRP, 0) > 0;
}

async function updateManualMrp(req, res) {
  try {
    const scan = await Inventory.findOne(scanLookupFilter(req.params.scanId, req.activeDealerId)).lean();
    if (!scan) return res.status(404).json({ success: false, message: 'Scan record not found' });
    const partNumber = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part || '');
    const masterPrice = await getMasterPrice(partNumber, scan.dealerCode, null);
    if (masterPriceMissing(masterPrice)) return missingMasterPriceResponse(res, partNumber);

    const now = new Date();
    const qty = numberValue(scan.qty !== undefined ? scan.qty : scan.quantity, 1);
    const oldMrp = numberValue(scan.manualMRP || scan.valuationMRP || scan.mrp || 0, 0);
    const oldDlc = numberValue(scan.dlc, 0);
    const update = {
      ...valuationFields({ masterPrice, qty }),
      mrpPendingUpdatedAt: now
    };
    const updated = await scanModification.updateScan(scan, update, req, { action: 'UPDATE' });
    const actor = req.user || {};
    await AuditLog.create({
      eventType: 'scan_pricing.updated',
      module: 'inventory',
      severity: 'info',
      message: `Scan pricing updated for ${scan.partNumber || scan.part || ''}`,
      actorId: String(actor.id || actor._id || actor.username || actor.email || ''),
      actorName: String(actor.name || actor.username || actor.email || ''),
      actorRole: String(actor.role || ''),
      deviceId: String(req.body.deviceId || scan.deviceId || ''),
      ipAddress: req.ip || '',
      userAgent: req.headers['user-agent'] || '',
      dealerCode: scan.dealerCode || '',
      auditId: scan.auditId || '',
      scanId: scan.scanId || scan.uniqueScanId || String(scan._id),
      partNumber: scan.partNumber || scan.part || '',
      metadata: {
        old_mrp: oldMrp,
        new_mrp: update.mrp,
        old_dlc: oldDlc,
        new_dlc: update.dlc,
        updated_by: String(actor.username || actor.name || actor.email || actor.id || ''),
        updated_at: now
      }
    }).catch(() => undefined);

    const publicRow = publicScan(updated);
    invalidateInventoryCaches(scanDashboardScope(publicRow), ['price']);
    if (req.io) {
      req.io.emit('mrp:updated', publicRow);
      req.io.emit('scan:saved', publicRow);
      req.io.emit('reports:update', {
        reason: 'scan-pricing-update',
        scan: publicRow,
        dealerCode: publicRow.dealerCode || '',
        auditId: publicRow.auditId || '',
        at: now
      });
    }
    return res.json({ success: true, scan: publicRow, message: 'MRP/DLC refreshed from Part Master' });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
}

async function updateScanDetails(req, res) {
  try {
    const rawIdentity = firstValue(req.body || {}, ['scanIdentity']);
    let scanIdentity = {};
    if (rawIdentity && typeof rawIdentity === 'object') {
      scanIdentity = rawIdentity;
    } else if (typeof rawIdentity === 'string') {
      try {
        scanIdentity = JSON.parse(rawIdentity);
      } catch (error) {
        scanIdentity = {};
      }
    }

    const lookupValues = [
      req.params.scanId,
      scanIdentity.id,
      scanIdentity.scanId,
      scanIdentity.uniqueScanId,
      scanIdentity.localId,
      scanIdentity.rowId,
      scanIdentity.syncKey
    ]
      .map((value) => String(value || '').trim())
      .filter(Boolean);

    let scan = null;
    for (const value of lookupValues) {
      scan = await Inventory.findOne(scanLookupFilter(value, req.activeDealerId)).lean();
      if (scan) break;
    }

    if (!scan) {
      const partNumberHint = normalizePartNumber(scanIdentity.originalPartNumber || scanIdentity.partNumber || firstValue(req.body || {}, ['partNumber', 'part', 'partNo']) || '');
      const qtyHint = optionalNumber(scanIdentity.originalQuantity || scanIdentity.quantity || firstValue(req.body || {}, ['qty', 'quantity']) || '');
      const binHint = upper(scanIdentity.originalBinLocation || scanIdentity.binLocation || firstValue(req.body || {}, ['binLocation', 'bin']) || '');
      const scanTypeHint = normalizeScanType(scanIdentity.originalScanType || scanIdentity.scanType || firstValue(req.body || {}, ['scanType']) || '');
      const dealerCodeHint = upper(req.activeDealerId || firstValue(req.body || {}, ['dealerCode']) || scanIdentity.dealerCode || '');
      const fallbackClauses = [];
      if (partNumberHint) fallbackClauses.push({ $or: [{ partNumber: partNumberHint }, { normalizedPartNumber: partNumberHint }, { part: partNumberHint }] });
      if (Number(qtyHint) > 0) fallbackClauses.push({ $or: [{ qty: Number(qtyHint) }, { quantity: Number(qtyHint) }] });
      if (binHint) fallbackClauses.push({ $or: [{ bin: binHint }, { binLocation: binHint }] });
      if (scanTypeHint) fallbackClauses.push({ $or: [{ scanType: scanTypeHint }, { type: scanTypeHint }] });
      if (dealerCodeHint) fallbackClauses.push({ dealerCode: dealerCodeHint });
      if (fallbackClauses.length) {
        scan = await Inventory.findOne({ $and: fallbackClauses }).sort({ createdAt: -1, updatedAt: -1, _id: -1 }).lean();
      }
    }

    if (!scan) return res.status(404).json({ success: false, message: 'Scan record not found' });

    const oldPartNumber = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part || '');
    const partNumber = normalizePartNumber(firstValue(req.body || {}, ['partNumber', 'part', 'partNo']) || oldPartNumber);
    const qty = optionalNumber(firstValue(req.body || {}, ['qty', 'quantity']));
    const binLocation = upper(firstValue(req.body || {}, ['binLocation', 'bin']));
    const scanType = normalizeScanType(firstValue(req.body || {}, ['scanType', 'type']) || scan.scanType || scan.type || 'INWARD');
    if (!partNumber) return res.status(400).json({ success: false, message: 'Part number is required.' });
    if (!['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE', 'AUDIT', 'VERIFICATION'].includes(scanType)) {
      return res.status(400).json({ success: false, message: 'Valid scan type is required.' });
    }
    if (!(Number(qty) > 0)) return res.status(400).json({ success: false, message: 'Quantity must be greater than zero.' });
    if (['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE'].includes(scanType) && !binLocation) {
      return res.status(400).json({ success: false, message: 'Bin location is required for this scan type.' });
    }

    const partChanged = partNumber !== oldPartNumber;
    const master = await findMasterPart(partNumber, scan.dealerCode);
    if (partChanged && !master) {
      return res.status(400).json({ success: false, message: INVALID_PART_MESSAGE });
    }
    const masterPrice = master ? await getMasterPrice(partNumber, scan.dealerCode, master) : null;
    if (masterPriceMissing(masterPrice)) return missingMasterPriceResponse(res, partNumber);
    const now = new Date();
    const priceFields = valuationFields({ masterPrice, master, qty });
    const update = {
      part: partNumber,
      partNumber,
      normalizedPartNumber: partNumber,
      qty,
      quantity: qty,
      ...priceFields,
      bin: binLocation,
      binLocation,
      mrpPendingUpdatedAt: now
    };
    if (scanType === 'FITTED') update.fittedQty = qty;
    if (['OUTWARD', 'FITTED', 'DAMAGE'].includes(scanType)) {
      update.autoDetectedBin = false;
      update.binSelectionMode = 'MANUAL';
      update.stockDeductedFromBin = binLocation;
    } else if (['INWARD', 'DAMAGE'].includes(scanType)) {
      update.autoDetectedBin = false;
      update.binSelectionMode = 'MANUAL';
    }
    if (master) {
      update.partName = master.partName || master.partDescription || '';
      update.partDescription = master.partDescription || master.partName || '';
      update.model = master.model || '';
      update.year = master.manufacturingYear || master.year || '';
      update.manufacturingYear = master.manufacturingYear || master.year || '';
      update.category = resolveCategoryFromMaster(master);
      update.productCategory = resolveCategoryFromMaster(master);
      update.productGroup = upper(master.productGroup || '');
      update.productType = upper(master.productType || '');
      update.partGroup = upper(master.partGroup || '');
      update.partSubGroup = upper(master.partSubGroup || '');
      update.gstCategory = upper(master.gstCategory || '');
      update.superceededBy = upper(master.superceededBy || '');
      update.masterFound = true;
      update.masterMatch = true;
      update.isMasterMatched = true;
      update.warnings = (Array.isArray(scan.warnings) ? scan.warnings : []).filter((warning) => !/not\s+found\s+in\s+master|unknown\s+part|invalid\s+part/i.test(String(warning || '')));
      update.remarks = String(scan.remarks || '')
        .split(',')
        .map((remark) => remark.trim())
        .filter((remark) => remark && !/not\s+found\s+in\s+master|unknown\s+part|invalid\s+part/i.test(remark))
        .join(', ');
    }

    update.scanType = scanType;
    update.type = scanType;
    update.movementType = movementTypeValue({ scanType });
    update.activeInventory = activeInventoryValue({ ...scan, ...update, scanType });
    update.remainingQty = editedScanRemainingQty(scan, qty, scanType);
    update.activeInventory = scanType === 'INWARD' && update.remainingQty > 0;
    const updated = await scanModification.updateScan(scan, update, req, { action: 'UPDATE' });
    const actor = req.user || {};
    await AuditLog.create({
      eventType: 'scan.details.updated',
      module: 'inventory',
      severity: 'info',
      message: `Scan details updated for ${partNumber}`,
      actorId: String(actor.id || actor._id || actor.username || actor.email || ''),
      actorName: String(actor.name || actor.username || actor.email || ''),
      actorRole: String(actor.role || ''),
      deviceId: String(req.body.deviceId || scan.deviceId || ''),
      ipAddress: req.ip || '',
      userAgent: req.headers['user-agent'] || '',
      dealerCode: scan.dealerCode || '',
      auditId: scan.auditId || '',
      scanId: scan.scanId || scan.uniqueScanId || String(scan._id),
      partNumber,
      metadata: {
        old_part_number: oldPartNumber,
        new_part_number: partNumber,
        old_quantity: numberValue(scan.qty !== undefined ? scan.qty : scan.quantity, 0),
        new_quantity: qty,
        old_mrp: numberValue(scan.valuationMRP || scan.mrp, 0),
        new_mrp: priceFields.mrp,
        old_dlc: numberValue(scan.dlc, 0),
        new_dlc: priceFields.dlc,
        old_bin_location: upper(scan.binLocation || scan.bin),
        new_bin_location: binLocation,
        updated_by: String(actor.username || actor.name || actor.email || actor.id || ''),
        updated_at: now
      }
    }).catch(() => undefined);

    const publicRow = publicScan(updated);
    invalidateInventoryCaches(scanDashboardScope(publicRow), ['price']);
    await refreshInventoryUpiState(publicRow).catch(() => undefined);
    // If a quantity correction makes stock available in a formerly removed
    // location, restore that central Bin Master record before clients refresh.
    await centralBins.recoverStockBins(publicRow.dealerCode || scan.dealerCode).catch(() => undefined);
    if (req.io) {
      req.io.emit('scan:saved', publicRow);
      req.io.emit('inventory:update', { reason: 'scan-details-update', scan: publicRow, dealerCode: publicRow.dealerCode || '', auditId: publicRow.auditId || '', at: now });
      req.io.emit('reports:update', { reason: 'scan-details-update', scan: publicRow, dealerCode: publicRow.dealerCode || '', auditId: publicRow.auditId || '', at: now });
      req.io.emit('stats:update');
    }
    return res.json({ success: true, scan: publicRow, message: 'Part details updated successfully' });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
}

async function saveScanRequest(req, res) {
  try {
    const rawScanInput = firstValue(req.body, ['rawScan', 'rawScanString', 'rawBarcode', 'rawScanValue', 'barcode', 'barcodeValue', 'scanValue', 'scanText']);
    scanDebug('[MANUAL SCAN] request received', {
      bodyKeys: Object.keys(req.body || {}).slice(0, 30),
      partNumber: req.body.partNumber || req.body.partNo || req.body.part || '',
      dealerCode: req.body.dealerCode || req.body.dealer || '',
      scanType: req.body.scanType || req.body.action || req.body.type || '',
      qty: req.body.qty || req.body.quantity || '',
      deviceId: req.body.deviceId || '',
      hasRawScan: Boolean(rawScanInput)
    });
    const parsed = parseRawScan(rawScanInput);
    const explicitPartInput = firstValue(req.body, ['part', 'partNumber', 'partNo', 'sku', 'itemCode']);
    const part = upper(parsed.part || explicitPartInput);
    const normalizedPartNumber = normalizePartNumber(part);
    const requestedDealerCode = upper(req.activeDealerId || req.body.dealerCode || req.body.dealer || parsed.dealerCode || '');
    let validation = null;
    let master = null;
    if (!requestedDealerCode) {
      validation = await masterValidation.validatePartAgainstMaster({
        partNumber: normalizedPartNumber,
        dealerCode: '',
        rawScannedValue: rawScanInput || parsed.rawScan || part,
        logger: SCAN_VERBOSE_LOGS ? console : null
      });
      master = validation.master;
    }

    const dealerCode = requestedDealerCode || upper(master ? master.dealerCode : '');
    const dealer = dealerCode ? await Dealer.findOne({ dealerCode }).lean() : null;
    const auditId = String(req.body.auditId || parsed.auditId || (dealer ? dealer.currentAuditId : '') || '').trim();
    
    // Check if audit is completed - prevent scanning
    if (auditId) {
      const audit = await Audit.findOne({ auditId }).lean();
      if (audit && isCompletedAudit(audit)) {
        return res.status(403).json({ 
          success: false, 
          message: 'Scanning is not allowed for completed audits. Only admin can reopen this audit.',
          auditCompleted: true
        });
      }
    }

    const type = normalizeScanType(req.body.type || req.body.scanType || req.body.action || parsed.type || 'INWARD');
    const timestamp = new Date();
    if (type === 'VERIFICATION') {
      if (!part) return res.status(400).json({ success: false, message: 'Part number is required' });
      const result = await verifyPartOnly({
        rawScan: String(rawScanInput || parsed.rawScan || part),
        partNumber: part,
        dealerCode,
        auditId
      });
      return res.json(result);
    }
    const mobileTime = firstValue(req.body, ['timestamp', 'scanTime', 'scannedAt', 'scanDateTime', 'dateTime', 'createdAt', 'localCreatedAt', 'localTimestamp']);
    scanDebug('[SCAN TIME] web/server scan received', {
      deviceId: req.body.deviceId || '',
      partNumber: part,
      dealerCode,
      scanType: type,
      ...dateDebugPayload({
        serverTime: timestamp,
        mobileTime,
        savedTime: timestamp
      })
    });
    let binLocation = String(firstValue(req.body, ['binLocation', 'bin', 'location']) || parsed.bin || '').trim().toUpperCase();
    const regdNo = upper(firstValue(req.body, ['regdNo', 'regNo', 'registrationNo', 'vehicleRegNo']));
    const jobCardNo = upper(firstValue(req.body, ['jobCardNo', 'jobcardNo', 'jobCard', 'jobNo']));
    let autoDetectedBin = false;
    let binSelectionMode = ['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE'].includes(type) ? 'MANUAL' : '';
    let stockDeductedFromBin = '';
    if (['OUTWARD', 'FITTED'].includes(type)) {
      if (!binLocation) return res.status(400).json({ success: false, message: BIN_REQUIRED_MESSAGE });
      const detected = await autoDetectOutwardBin({ dealerCode, auditId, partNumber: part, binLocation });
      if (!detected || !detected.binLocation) {
        return res.status(409).json({ success: false, message: NO_OUTWARD_STOCK_MESSAGE });
      }
      binLocation = detected.binLocation;
      autoDetectedBin = false;
      binSelectionMode = 'MANUAL';
      stockDeductedFromBin = detected.binLocation;
    }
    const rawPartOnlyManualEntry = sourceLooksManual(req.body)
      && rawScanInput
      && explicitPartInput
      && normalizePartNumber(rawScanInput) === normalizePartNumber(explicitPartInput);
    const rawScanText = rawPartOnlyManualEntry ? '' : String(rawScanInput || parsed.rawScan || '');
    const upiId = extractUpiId(req.body, parsed);
    const upiNo = upiId;
    const upiCode = inventoryUpiCode({
      ...req.body,
      upiCode: upiNo,
      upiNo,
      upiId,
      rawScanString: rawScanText,
      rawScan: rawScanText
    });
    const movementType = inventoryMovementType({ scanType: type, type });
    const entrySource = normalizeSource(
      firstValue(req.body, ['entryMode', 'scanMode', 'scanSource', 'source']),
      rawScanText || upiId ? 'barcode' : 'manual'
    );
    const manualEntryMode = isManualEntryMode(req.body, rawScanText, upiId);
    const qtyInput = firstValue(req.body, ['qty', 'quantity', 'count']);
    const quantityResolution = resolveScanQuantity(parsed, qtyInput);
    const preQty = quantityResolution.quantity;
    scanDebug('[SCAN QTY] API normalized', {
      partNumber: part,
      dealerCode,
      encodedQuantity: parsed.quantityProvided ? parsed.qty : null,
      clientQuantity: qtyInput ?? null,
      resolvedQuantity: preQty,
      quantitySource: quantityResolution.encoded ? 'encoded' : qtyInput !== undefined ? 'request' : 'default'
    });
    if (quantityResolution.error) {
      return res.status(400).json({ success: false, message: quantityResolution.error });
    }
    if (quantityResolution.invalidRequest) {
      return res.status(400).json({ success: false, message: 'Quantity must be numeric.' });
    }
    if (!(Number(preQty) > 0)) {
      return res.status(400).json({ success: false, message: 'Quantity must be greater than zero.' });
    }
    // Check the normalized quantity against the selected physical source bin.
    // A positive balance alone is not enough to authorize a deduction.
    if (['OUTWARD', 'FITTED', 'DAMAGE'].includes(type)) {
      if (!binLocation) return res.status(400).json({ success: false, message: BIN_REQUIRED_MESSAGE });
      const detected = await autoDetectOutwardBin({ dealerCode, auditId, partNumber: part, binLocation, quantity: preQty });
      if (!detected || !detected.binLocation) {
        return res.status(409).json({ success: false, message: NO_OUTWARD_STOCK_MESSAGE });
      }
      binLocation = detected.binLocation;
      autoDetectedBin = false;
      binSelectionMode = 'MANUAL';
      stockDeductedFromBin = detected.binLocation;
    }
    const duplicateIdentityRaw = rawScanText || upiNo;
    const serverSavedStatus = normalizedSyncStatus({
      ...req.body,
      source: entrySource,
      scanMode: req.body.scanMode || (entrySource === 'manual' ? 'Manual' : 'Barcode/Web Scan')
    });
    const trustedUser = req.user || {};
    const requestUser = {
      userId: String(trustedUser.id || trustedUser._id || trustedUser.username || '').trim(),
      loginId: String(trustedUser.username || trustedUser.email || '').trim().toLowerCase(),
      staffName: String(trustedUser.name || trustedUser.username || trustedUser.email || '').trim(),
      userName: String(trustedUser.name || trustedUser.username || trustedUser.email || '').trim()
    };
    const duplicateUserKey = requestUser.userId || requestUser.loginId || requestUser.userName || requestUser.staffName;
    const serverSavedSynced = serverSavedStatus === 'synced';
    const syncKey = String(req.body.syncKey || buildSyncKey({ dealerCode, upiId, partNumber: part, scanType: type, timestamp })).trim();
    const uniqueScanId = scanIdentity({ ...req.body, syncKey }, parsed);
    const manualAddRequestId = manualEntryMode
      ? clean(req.body.manualAddRequestId || uniqueScanId)
      : '';
    const rawUpiHash = duplicatePolicy.rawUpiHash({
      ...req.body,
      dealerCode,
      auditId,
      scanType: type,
      partNumber: part,
      rawScanString: rawScanText,
      upiId,
      upiNo
    });
    const globalUpiKey = duplicatePolicy.globalUpiKey({ ...req.body, rawScanString: rawScanText, upiId, upiNo });
    const allowCrossBinDuplicate = duplicatePolicy.allowCrossBinDuplicate({
      ...req.body,
      dealerCode,
      auditId,
      scanType: type,
      type,
      partNumber: part,
      binLocation,
      bin: binLocation,
      upiNo,
      upiId
    });
    const storedUpiToken = upiCode || upiNo;
    const qrFingerprint = duplicateIdentityRaw ? makeQrFingerprint({
      ...req.body,
      dealerCode,
      auditId,
      scanType: type,
      partNumber: part,
      upiId,
      rawScanString: rawScanText,
      binLocation,
      userId: requestUser.userId,
      loginId: requestUser.loginId,
      userName: requestUser.userName || requestUser.staffName
    }) : '';
    const finalQrFingerprint = type === 'FITTED' ? '' : (type === 'OUTWARD' && qrFingerprint ? `OUTWARD:${qrFingerprint}` : qrFingerprint);
    const duplicateQuery = duplicateScanFilter(uniqueScanId, finalQrFingerprint, dealerCode, rawScanText, upiNo, binLocation, auditId, duplicateUserKey, type);
    let existing = null;
    let duplicateReason = '';
    let duplicateMessage = '';
    let upiDuplicate = false;

    if (!existing && type === 'FITTED' && regdNo && jobCardNo) {
      existing = await Inventory.findOne(fittedAnyIdentityFilter({ dealerCode, partNumber: part, regdNo, jobCardNo, auditId })).lean();
    } else if (!existing) {
      existing = duplicateQuery ? await Inventory.findOne(duplicateQuery).lean() : null;
    }
    if (!existing && type !== 'VERIFICATION') {
      const backendDuplicate = await findBackendDuplicate({
        ...req.body,
        uniqueScanId,
        scanId: uniqueScanId,
        syncKey,
        rawUpiHash,
        qrFingerprint: finalQrFingerprint,
        partNumber: part,
        dealerCode,
        auditId,
        scanType: type,
        rawScan: rawScanText,
        rawScanString: rawScanText,
        rawUpi: rawScanText,
        upiNo,
        upiId
      });
      if (backendDuplicate) {
        existing = backendDuplicate.existing;
        duplicateReason = backendDuplicate.reason;
        duplicateMessage = backendDuplicate.message;
        upiDuplicate = Boolean(backendDuplicate.upiDuplicate);
      } 
    }

    // Smart Bin Check
    const smartBinDecision = String(req.body.smartBinDecision || '').trim().toUpperCase();
    if (!existing && !smartBinDecision) {
      const smartBinState = await smartBinSuggestionForScan({
        ...req.body,
        partNumber: part,
        dealerCode,
        auditId,
        binLocation
      });
      if (smartBinState.shouldPrompt) {
        const existingBinText = smartBinState.existingBins.map(b => b.binLocation).join(', ');
        const customMessage = `Part ${part} is already available in bin(s): ${existingBinText}. Would you like to scan in an existing bin or continue with ${binLocation}?`;

        return res.status(409).json({
          success: false,
          ...smartBinState,
          smartBinWarning: true,
          message: smartBinState.message,
          smartBinSuggestion: smartBinState
        });
      }
    }

    if (!upiDuplicate && existing && movementType !== 'VERIFICATION') {
      const activeFilter = duplicatePolicy.activeUpiDuplicateFilter({
        dealerCode,
        auditId,
        upiCode,
        upiNo,
        upiId,
        rawScanString: rawScanText,
        rawScan: rawScanText
      });
      const activeExisting = activeFilter ? await Inventory.findOne(activeFilter).sort({ timestamp: 1, createdAt: 1 }).lean() : null;
      if (activeExisting) {
        existing = activeExisting;
        upiDuplicate = true;
        duplicateReason = 'Duplicate QR/UPI already scanned';
        duplicateMessage = duplicatePolicy.duplicateUpiMessage(activeExisting);
      }
    }
    if (existing) {
      existing = await backfillDuplicateMrp(existing, {
        partNumber: part,
        rawScanText,
          masterPrice: await getMasterPrice(part, dealerCode, null),
          qty: preQty,
        });
      if (type === 'FITTED') {
        if (booleanFlag(req.body.addFittedQuantity || req.body.confirmAddQuantity)) {
          if (existing.isDeleted === true) {
            return res.status(409).json({ success: false, message: 'Deleted scans must be restored before quantity can be changed.' });
          }
          if (!req.user || auth.normalizeRole(req.user.role) !== 'admin') {
            return res.status(403).json({ success: false, message: 'Admin permission required.' });
          }
          const addQty = numberValue(firstValue(req.body, ['qty', 'quantity', 'count']) || parsed.qty, 1);
          const updated = await updateFittedScanQuantity(existing, addQty, req);
          if (req.io) {
            req.io.emit('scan:saved', publicScan(updated || existing));
            req.io.emit('stats:update');
          }
          return res.json({
            success: true,
            updated: true,
            duplicate: false,
            message: 'Fitted part quantity updated for this vehicle/job card',
            scan: updated || existing
          });
        }
        return res.status(409).json({
          success: false,
          duplicate: true,
          fittedDuplicate: true,
          message: 'This fitted part already exists for this vehicle/job card. Add quantity?',
          scan: existing
        });
      }
      logDuplicateScan({
        ...req.body,
        uniqueScanId,
        scanId: uniqueScanId,
        qrFingerprint: finalQrFingerprint,
        rawUpiHash,
        partNumber: part,
        dealerCode,
        binLocation,
        scanType: type,
        rawScan: rawScanText,
        upiNo
      }, existing).catch(() => undefined);
      if (req.io) {
        req.io.emit('scan:duplicate', publicScan(existing));
        req.io.emit('stats:update');
      }
      return res.status(409).json({
        success: false,
        skipped: true,
        duplicate: true,
        upiDuplicate,
        message: duplicateMessage || `${duplicatePolicy.DUPLICATE_PART_MESSAGE} First scanned by ${existing.userName || existing.staffName || existing.loginId || 'Unknown'}, at ${formatIstDateTime(existing.timestamp) || '-'}, Bin ${existing.binLocation || existing.bin || '-'}.`,
        reason: duplicateReason || duplicatePolicy.DUPLICATE_PART_MESSAGE,
        scan: existing
      });
    }

    if (!validation) {
      validation = await masterValidation.validatePartAgainstMaster({
        partNumber: normalizedPartNumber,
        dealerCode,
        rawScannedValue: rawScanInput || parsed.rawScan || part,
        logger: SCAN_VERBOSE_LOGS ? console : null
      });
      master = validation.master;
    }
    if (!master) {
      await logValidationFailure({
        ...req.body,
        partNumber: part,
        dealerCode,
        auditId,
        rawScan: rawScanText,
        scanType: type,
        source: entrySource,
        defaultScanMode: manualEntryMode ? 'Manual' : 'Barcode/Web Scan',
        originalScanId: uniqueScanId
      }, INVALID_PART_MESSAGE, timestamp).catch(() => undefined);
      return res.status(400).json({ success: false, message: INVALID_PART_MESSAGE });
    }

    if (!part) {
      scanDebug('[MANUAL SCAN] validation failed', { reason: 'Part number is required', parsed });
      return res.status(400).json({ success: false, message: 'Part number is required' });
    }
    if (!isValidPartNumber(part)) {
      scanDebug('[MANUAL SCAN] validation failed', { reason: 'Invalid part number format', part, rawScanInput });
      return res.status(400).json({ success: false, message: 'Invalid part number format' });
    }
    if (['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE'].includes(type) && !binLocation) {
      scanDebug('[MANUAL SCAN] validation failed', { reason: BIN_REQUIRED_MESSAGE, part });
      return res.status(400).json({ success: false, message: BIN_REQUIRED_MESSAGE });
    }
    if (type === 'FITTED' && (!regdNo || !jobCardNo)) {
      const message = 'Regd No and Job Card No are required for fitted parts.';
      scanDebug('[MANUAL SCAN] validation failed', { reason: message, part });
      return res.status(400).json({ success: false, message });
    }
    if (!dealerCode) {
      scanDebug('[MANUAL SCAN] validation failed', { reason: 'Dealer code is required', part });
      return res.status(400).json({ success: false, message: 'Dealer code is required' });
    }
    if (!dealer) {
      scanDebug('[MANUAL SCAN] validation failed', { reason: 'Invalid dealer code', dealerCode, part });
      return res.status(400).json({ success: false, message: 'Valid dealer code is required' });
    }
    if (!VALID_TYPES.includes(type)) {
      scanDebug('[MANUAL SCAN] validation failed', { reason: 'Invalid scan type', type, part, dealerCode });
      return res.status(400).json({ success: false, message: 'Invalid scan type' });
    }
    const role = auth.normalizeRole(req.user?.role, '');
    const roleError = roleScanError(role, type);
    if (roleError) return res.status(403).json({ success: false, message: roleError });

    const qty = preQty;
    const masterPrice = master ? await getMasterPrice(part, dealerCode, master, auditId) : null;
    if (master && masterPriceMissing(masterPrice)) {
      return missingMasterPriceResponse(res, part);
    }
    const valueFields = valuationFields({ masterPrice, master, qty });
    const finalMRP = Number(valueFields.valuationMRP || 0);
    const finalDlc = Number(valueFields.dlc || 0);
    const candidate = {
      part,
      dealerCode,
      auditId,
      rawScan: rawScanText,
      rawScanProvided: Boolean(rawScanInput || parsed.rawScan),
      mrp: finalMRP,
      mrpProvided: finalMRP > 0,
      dlc: finalDlc,
      dlcProvided: finalDlc > 0
    };

    const warnings = await validateScan(candidate, master, timestamp);
    if (!master && manualEntryMode) {
      warnings.push('Manual part saved without master catalogue match');
    }
    let scan;
    try {
      scan = await Inventory.create({
      uniqueScanId,
      scanId: uniqueScanId,
      qrFingerprint: finalQrFingerprint,
      rawUpiHash,
      globalUpiKey,
      part,
      partNumber: part,
      normalizedPartNumber,
      partName: master ? master.partName : String(req.body.partName || ''),
      partDescription: master ? (master.partDescription || master.partName || '') : String(req.body.partDescription || req.body.partName || ''),
      model: master ? master.model : String(req.body.model || ''),
      year: master ? (master.manufacturingYear || master.year) : String(req.body.manufacturingYear || req.body.year || ''),
      manufacturingYear: master ? (master.manufacturingYear || master.year) : String(req.body.manufacturingYear || req.body.year || ''),
      category: resolveCategoryFromMaster(master || { productCategory: req.body.productCategory || req.body.category || '' }),
      productCategory: resolveCategoryFromMaster(master || { productCategory: req.body.productCategory || req.body.category || '' }),
      productGroup: master ? master.productGroup || '' : String(req.body.productGroup || '').toUpperCase(),
      productType: master ? master.productType || '' : String(req.body.productType || '').toUpperCase(),
      superceededBy: master ? master.superceededBy || '' : String(req.body.superceededBy || '').toUpperCase(),
      partGroup: master ? master.partGroup || '' : String(req.body.partGroup || '').toUpperCase(),
      partSubGroup: master ? master.partSubGroup || '' : String(req.body.partSubGroup || '').toUpperCase(),
      gstCategory: master ? master.gstCategory || '' : String(req.body.gstCategory || '').toUpperCase(),
      qty,
      quantity: qty,
      mrp: valueFields.mrp,
      scanMRP: valueFields.scanMRP,
      manualMRP: valueFields.manualMRP,
      valuationMRP: valueFields.valuationMRP,
      valuationSource: valueFields.valuationSource,
      finalInventoryValue: valueFields.finalInventoryValue,
      defaultMRP: valueFields.defaultMRP,
      finalMRP,
      mrpStatus: valueFields.mrpStatus,
      mrpPendingUpdatedAt: valueFields.mrpPendingUpdatedAt,
      currentCatalogueMRP: valueFields.currentCatalogueMRP,
      currentCatalogueDLC: valueFields.currentCatalogueDLC || valueFields.dlc || 0,
      priceHistoryId: valueFields.priceHistoryId,
      pricePeriodFrom: valueFields.pricePeriodFrom,
      pricePeriodTo: valueFields.pricePeriodTo,
      pricePeriodMatched: valueFields.pricePeriodMatched,
      pricePeriodStatus: valueFields.pricePeriodStatus,
      dlc: valueFields.currentCatalogueDLC || valueFields.dlc || 0,
      dlc: finalDlc,
      inwardQuantitySnapshot: type === 'INWARD' ? qty : null,
      inwardDlcSnapshot: type === 'INWARD' ? finalDlc : null,
      inwardLedgerRecordedAt: type === 'INWARD' ? timestamp : null,
      inwardLedgerTransactionRef: type === 'INWARD' ? uniqueScanId : '',
      allowCrossBinDuplicate,
      smartBinEnabled: booleanFlag(req.body.smartBinEnabled),
      smartBinDecision: String(req.body.smartBinDecision || '').trim().toUpperCase(),
      smartBinReason: String(req.body.smartBinReason || '').trim(),
      smartBinSuggestedBin: String(req.body.smartBinSuggestedBin || '').trim().toUpperCase(),
      smartBinSelectedBin: String(req.body.smartBinSelectedBin || binLocation || '').trim().toUpperCase(),
      smartBinCurrentBin: String(req.body.smartBinCurrentBin || binLocation || '').trim().toUpperCase(),
      smartBinExistingBins: Array.isArray(req.body.smartBinExistingBins) ? req.body.smartBinExistingBins : [],
      smartBinAllowMultipleLocations: req.body.smartBinAllowMultipleLocations === undefined ? undefined : booleanFlag(req.body.smartBinAllowMultipleLocations),
      smartBinMaxAllowedLocationsPerPart: req.body.smartBinMaxAllowedLocationsPerPart === undefined
        ? undefined
        : Math.max(1, numberValue(req.body.smartBinMaxAllowedLocationsPerPart, 3) || 3),
      smartBinReasonRequired: req.body.smartBinReasonRequired === undefined ? undefined : booleanFlag(req.body.smartBinReasonRequired),
      smartBinLocationType: String(req.body.smartBinLocationType || (allowCrossBinDuplicate ? 'SECONDARY' : 'PRIMARY')).trim().toUpperCase(),
      smartBinIsSecondaryLocation: req.body.smartBinIsSecondaryLocation === undefined
        ? allowCrossBinDuplicate
        : booleanFlag(req.body.smartBinIsSecondaryLocation),
      smartBinCheckedAt: String(req.body.smartBinCheckedAt || '').trim(),
      smartBinDecisionAt: String(req.body.smartBinDecisionAt || '').trim(),
      smartBinDecisionBy: String(req.body.smartBinDecisionBy || req.body.userName || req.body.staffName || '').trim(),
      smartBinAuditTrail: req.body.smartBinAuditTrail && typeof req.body.smartBinAuditTrail === 'object' ? req.body.smartBinAuditTrail : undefined,
      upiCode: storedUpiToken,
      bin: binLocation,
      binLocation,
      autoDetectedBin,
      binSelectionMode,
      regdNo,
      jobCardNo,
      movementType,
      activeInventory: type === 'INWARD',
      remainingQty: type === 'INWARD' ? qty : 0,
      isFitted: type === 'FITTED',
      fittedQty: type === 'FITTED' ? qty : 0,
      fittedLocation: type === 'FITTED' ? 'VEHICLE' : '',
      status: type === 'FITTED' ? 'FITTED_PENDING' : type === 'DAMAGE' ? 'DAMAGE_STOCK' : '',
      stockDeductedFromBin,
      type,
      scanType: type,
      upiId,
      upiNo: storedUpiToken,
      dealerCode,
      dealerName: dealer ? dealer.dealerName : String(req.body.dealerName || ''),
      auditId,
      rawScan: candidate.rawScan,
      rawScanString: candidate.rawScan,
      rawBarcode: candidate.rawScan,
      rawQR: candidate.rawScan,
      rawUpi: candidate.rawScan,
      source: entrySource,
      scanMode: req.body.scanMode || (isManualSource(entrySource) ? 'Manual' : 'Barcode/Web Scan'),
      deviceId: String(req.body.deviceId || ''),
      deviceName: String(req.body.deviceName || req.body.device || ''),
      userId: requestUser.userId,
      loginId: requestUser.loginId,
      staffName: requestUser.staffName,
      userName: requestUser.userName,
      createdBy: requestUser.userId || requestUser.loginId,
      createdByUsername: requestUser.loginId,
      createdByName: requestUser.userName || requestUser.staffName,
      createdByRole: role,
      role,
      timestamp,
      scanTime: timestamp,
      serverReceivedAt: timestamp,
      mobileReceivedTime: mobileTime || '',
      mobileReceivedTimeUtc: validDate(mobileTime)?.toISOString() || '',
      synced: serverSavedSynced,
      isSynced: serverSavedSynced,
      syncStatus: serverSavedStatus,
      scanStatus: type === 'OUTWARD' ? 'OUTWARD_DONE' : 'ACCEPTED',
      syncError: '',
      syncKey,
      lastManualAddRequestId: manualAddRequestId,
      warnings,
      remarks: warnings.join(', '),
      masterFound: Boolean(master),
      masterMatch: Boolean(master),
      isMasterMatched: Boolean(master),
      overrideBy: warnings.length && req.user ? req.user.username || req.user.name : ''
      });
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      let duplicate = duplicateQuery ? await Inventory.findOne(duplicateQuery).lean() : null;
      if (duplicate) {
        duplicate = await backfillDuplicateMrp(duplicate, {
          partNumber: part,
          rawScanText,
          masterPrice,
          qty,
        });
        schedulePostSaveScanMaintenance(duplicate, req, { incrementalBinHistory: false });
        emitScanUpdate(req, duplicate).catch((emitError) => console.warn('[MANUAL SCAN] duplicate replay realtime failed', emitError.message));
        return res.json({
          success: true,
          alreadyApplied: true,
          updated: true,
          duplicate: false,
          scan: publicScan(duplicate),
          message: 'Scan already saved successfully.'
        });
      }
      if (!duplicate) {
        const backendDuplicate = await findBackendDuplicate({
          ...req.body,
          uniqueScanId,
          scanId: uniqueScanId,
          syncKey,
          rawUpiHash,
          globalUpiKey,
          qrFingerprint: finalQrFingerprint,
          partNumber: part,
          dealerCode,
          auditId,
          scanType: type,
          rawScan: rawScanText,
          rawScanString: rawScanText,
          rawUpi: rawScanText,
          upiNo,
          upiId
        });
          duplicate = backendDuplicate && backendDuplicate.existing;
          upiDuplicate = Boolean(backendDuplicate && backendDuplicate.upiDuplicate);
      }
      if (duplicate) {
        duplicate = await backfillDuplicateMrp(duplicate, {
          partNumber: part,
          rawScanText,
          masterPrice,
          qty,
        });
        logDuplicateScan({
          ...req.body,
          uniqueScanId,
          scanId: uniqueScanId,
          qrFingerprint: finalQrFingerprint,
          rawUpiHash,
          partNumber: part,
          dealerCode,
          binLocation,
          scanType: type,
          rawScan: candidate.rawScan
        }, duplicate).catch(() => undefined);
        if (req.io) {
          req.io.emit('scan:duplicate', publicScan(duplicate));
          req.io.emit('stats:update');
        }
        return res.status(409).json({
          success: false,
          skipped: true,
          duplicate: true,
          upiDuplicate,
          message: upiDuplicate ? duplicatePolicy.duplicateUpiMessage(duplicate) : duplicatePolicy.DUPLICATE_PART_MESSAGE,
          reason: upiDuplicate ? 'Duplicate QR/UPI already scanned' : duplicatePolicy.DUPLICATE_PART_MESSAGE,
          scan: duplicate
        });
      }
      throw error;
    }

    scanDebug('[SCAN QTY] database persisted', {
      id: scan._id,
      partNumber: scan.partNumber,
      dealerCode: scan.dealerCode,
      scanType: scan.scanType,
      qty: scan.qty,
      quantity: scan.quantity
    });
    scanDebug('[SCAN TIME] saved PostgreSQL timestamp verified', {
      id: scan._id,
      partNumber: scan.partNumber,
      dealerCode: scan.dealerCode,
      scanType: scan.scanType,
      deviceId: scan.deviceId,
      ...dateDebugPayload({
        serverTime: timestamp,
        mobileTime,
        savedTime: scan.timestamp || scan.createdAt
      })
    });
    scanDebug('[MANUAL SCAN] DB insert success', {
      id: scan._id,
      partNumber: scan.partNumber,
      dealerCode: scan.dealerCode,
      scanType: scan.scanType,
      qty: scan.qty,
      quantity: scan.quantity,
      deviceId: scan.deviceId
    });
    scanDebug('SAVED_VALID_SCAN', { id: scan._id, partNumber: scan.partNumber, dealerCode: scan.dealerCode });
    scanDebug("Matched category:", scan.category || '');
    scanDebug("Matched partDescription:", scan.partDescription || scan.partName || '');
    schedulePostSaveScanMaintenance(scan, req);
    emitScanUpdate(req, scan).catch((error) => console.warn('[MANUAL SCAN] realtime refresh failed', error.message));
    res.status(201).json({ success: true, scan, warnings, message: type === 'FITTED' ? 'Fitted part saved successfully' : 'Scan saved successfully' });
  } catch (error) {
    console.error('[MANUAL SCAN] save failed', { message: error.message, stack: error.stack });
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
}

function isManualScanRecord(scan = {}) {
  const source = normalizeSource(scan.source || scan.scanSource || scan.scanMode || scan.entryMode, '');
  const text = [scan.source, scan.scanSource, scan.scanMode, scan.entryMode, scan.scanSourceLabel]
    .map((value) => String(value || '').toLowerCase())
    .join(' ');
  const rawText = scanRawText(scan);
  return isManualSource(source)
    || /\bmanual\b/.test(text)
    || /^MANUAL:/i.test(rawText)
    || /MANUAL_ENTERED_MRP/i.test(String(scan.valuationSource || ''))
    || numberValue(scan.manualMRP, 0) > 0;
}

async function updateManualMrp(req, res) {
  try {
    const scan = await Inventory.findOne(scanLookupFilter(req.params.scanId, req.activeDealerId)).lean();
    if (!scan) return res.status(404).json({ success: false, message: 'Scan record not found' });
    const partNumber = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part || '');
    const masterPrice = await getMasterPrice(partNumber, scan.dealerCode, null);
    if (masterPriceMissing(masterPrice)) return missingMasterPriceResponse(res, partNumber);

    const now = new Date();
    const qty = numberValue(scan.qty !== undefined ? scan.qty : scan.quantity, 1);
    const oldMrp = numberValue(scan.manualMRP || scan.valuationMRP || scan.mrp || 0, 0);
    const oldDlc = numberValue(scan.dlc, 0);
    const update = {
      ...valuationFields({ masterPrice, qty }),
      mrpPendingUpdatedAt: now
    };
    const updated = await scanModification.updateScan(scan, update, req, { action: 'UPDATE' });
    const actor = req.user || {};
    await AuditLog.create({
      eventType: 'scan_pricing.updated',
      module: 'inventory',
      severity: 'info',
      message: `Scan pricing updated for ${scan.partNumber || scan.part || ''}`,
      actorId: String(actor.id || actor._id || actor.username || actor.email || ''),
      actorName: String(actor.name || actor.username || actor.email || ''),
      actorRole: String(actor.role || ''),
      deviceId: String(req.body.deviceId || scan.deviceId || ''),
      ipAddress: req.ip || '',
      userAgent: req.headers['user-agent'] || '',
      dealerCode: scan.dealerCode || '',
      auditId: scan.auditId || '',
      scanId: scan.scanId || scan.uniqueScanId || String(scan._id),
      partNumber: scan.partNumber || scan.part || '',
      metadata: {
        old_mrp: oldMrp,
        new_mrp: update.mrp,
        old_dlc: oldDlc,
        new_dlc: update.dlc,
        updated_by: String(actor.username || actor.name || actor.email || actor.id || ''),
        updated_at: now
      }
    }).catch(() => undefined);

    const publicRow = publicScan(updated);
    invalidateInventoryCaches(scanDashboardScope(publicRow), ['price']);
    if (req.io) {
      req.io.emit('mrp:updated', publicRow);
      req.io.emit('scan:saved', publicRow);
      req.io.emit('reports:update', {
        reason: 'scan-pricing-update',
        scan: publicRow,
        dealerCode: publicRow.dealerCode || '',
        auditId: publicRow.auditId || '',
        at: now
      });
    }
    return res.json({ success: true, scan: publicRow, message: 'MRP/DLC refreshed from Part Master' });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
}

async function updateScanDetails(req, res) {
  try {
    const scan = await Inventory.findOne(scanLookupFilter(req.params.scanId, req.activeDealerId)).lean();
    if (!scan) return res.status(404).json({ success: false, message: 'Scan record not found' });
    assertScanModificationAccess(req, scan);

    // Quantity corrections are an authorised, audited operation.  Inward rows
    // used to be rejected here even when the user was correcting a manual
    // entry, which made the "Edit Quantity" control unusable.  The update is
    // still performed through ScanModificationService: it requires a reason,
    // writes a before/after audit record and prevents a quantity below stock
    // that has already been used by a later movement.

    const oldPartNumber = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part || '');
    const partNumber = normalizePartNumber(firstValue(req.body || {}, ['partNumber', 'part', 'partNo']) || oldPartNumber);
    const qty = optionalNumber(firstValue(req.body || {}, ['qty', 'quantity']));
    const binLocation = upper(firstValue(req.body || {}, ['binLocation', 'bin']));
    const scanType = normalizeScanType(firstValue(req.body || {}, ['scanType', 'type']) || scan.scanType || scan.type || 'INWARD');
    if (!VALID_TYPES.includes(scanType)) return res.status(400).json({ success: false, message: 'Valid scan type is required.' });

    if (!partNumber) return res.status(400).json({ success: false, message: 'Part number is required.' });
    if (!(Number(qty) > 0)) return res.status(400).json({ success: false, message: 'Quantity must be greater than zero.' });
    if (['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE'].includes(scanType) && !binLocation) {
      return res.status(400).json({ success: false, message: 'Bin location is required for this scan type.' });
    }

    const partChanged = partNumber !== oldPartNumber;
    const master = await findMasterPart(partNumber, scan.dealerCode);
    if (partChanged && !master) {
      return res.status(400).json({ success: false, message: INVALID_PART_MESSAGE });
    }
    const masterPrice = master ? await getMasterPrice(partNumber, scan.dealerCode, master) : null;
    if (masterPriceMissing(masterPrice)) return missingMasterPriceResponse(res, partNumber);
    const now = new Date();
    const priceFields = valuationFields({ masterPrice, master, qty });
    const update = {
      part: partNumber,
      partNumber,
      normalizedPartNumber: partNumber,
      qty,
      quantity: qty,
      ...priceFields,
      bin: binLocation,
      binLocation,
      mrpPendingUpdatedAt: now
    };
    if (scanType === 'FITTED') update.fittedQty = qty;
    if (['OUTWARD', 'FITTED', 'DAMAGE'].includes(scanType)) {
      update.autoDetectedBin = false;
      update.binSelectionMode = 'MANUAL';
      update.stockDeductedFromBin = binLocation;
    } else if (['INWARD', 'DAMAGE'].includes(scanType)) {
      update.autoDetectedBin = false;
      update.binSelectionMode = 'MANUAL';
    }
    if (master) {
      update.partName = master.partName || master.partDescription || '';
      update.partDescription = master.partDescription || master.partName || '';
      update.model = master.model || '';
      update.year = master.manufacturingYear || master.year || '';
      update.manufacturingYear = master.manufacturingYear || master.year || '';
      update.category = resolveCategoryFromMaster(master);
      update.productCategory = resolveCategoryFromMaster(master);
      update.productGroup = upper(master.productGroup || '');
      update.productType = upper(master.productType || '');
      update.partGroup = upper(master.partGroup || '');
      update.partSubGroup = upper(master.partSubGroup || '');
      update.gstCategory = upper(master.gstCategory || '');
      update.superceededBy = upper(master.superceededBy || '');
      update.masterFound = true;
      update.masterMatch = true;
      update.isMasterMatched = true;
      update.warnings = (Array.isArray(scan.warnings) ? scan.warnings : []).filter((warning) => !/not\s+found\s+in\s+master|unknown\s+part|invalid\s+part/i.test(String(warning || '')));
      update.remarks = String(scan.remarks || '')
        .split(',')
        .map((remark) => remark.trim())
        .filter((remark) => remark && !/not\s+found\s+in\s+master|unknown\s+part|invalid\s+part/i.test(remark))
        .join(', ');
    }

    update.scanType = scanType;
    update.type = scanType;
    update.movementType = movementTypeValue({ scanType });
    update.activeInventory = activeInventoryValue({ ...scan, ...update, scanType });
    update.remainingQty = editedScanRemainingQty(scan, qty, scanType);
    update.activeInventory = scanType === 'INWARD' && update.remainingQty > 0;
    const updated = await scanModification.updateScan(scan, update, req, { action: 'UPDATE' });
    const actor = req.user || {};
    await AuditLog.create({
      eventType: 'scan.details.updated',
      module: 'inventory',
      severity: 'info',
      message: `Scan details updated for ${partNumber}`,
      actorId: String(actor.id || actor._id || actor.username || actor.email || ''),
      actorName: String(actor.name || actor.username || actor.email || ''),
      actorRole: String(actor.role || ''),
      deviceId: String(req.body.deviceId || scan.deviceId || ''),
      ipAddress: req.ip || '',
      userAgent: req.headers['user-agent'] || '',
      dealerCode: scan.dealerCode || '',
      auditId: scan.auditId || '',
      scanId: scan.scanId || scan.uniqueScanId || String(scan._id),
      partNumber,
      metadata: {
        old_part_number: oldPartNumber,
        new_part_number: partNumber,
        old_quantity: numberValue(scan.qty !== undefined ? scan.qty : scan.quantity, 0),
        new_quantity: qty,
        old_mrp: numberValue(scan.valuationMRP || scan.mrp, 0),
        new_mrp: priceFields.mrp,
        old_dlc: numberValue(scan.dlc, 0),
        new_dlc: priceFields.dlc,
        old_bin_location: upper(scan.binLocation || scan.bin),
        new_bin_location: binLocation,
        updated_by: String(actor.username || actor.name || actor.email || actor.id || ''),
        updated_at: now
      }
    }).catch(() => undefined);

    const publicRow = publicScan(updated);
    invalidateInventoryCaches(scanDashboardScope(publicRow), ['price']);
    await refreshInventoryUpiState(publicRow).catch(() => undefined);
    if (req.io) {
      req.io.emit('scan:saved', publicRow);
      req.io.emit('inventory:update', { reason: 'scan-details-update', scan: publicRow, dealerCode: publicRow.dealerCode || '', auditId: publicRow.auditId || '', at: now });
      req.io.emit('reports:update', { reason: 'scan-details-update', scan: publicRow, dealerCode: publicRow.dealerCode || '', auditId: publicRow.auditId || '', at: now });
      req.io.emit('stats:update');
    }
    return res.json({ success: true, scan: publicRow, message: 'Part details updated successfully' });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
}

async function saveScanRequest(req, res) {
  try {
    const rawScanInput = firstValue(req.body, ['rawScan', 'rawScanString', 'rawBarcode', 'rawScanValue', 'barcode', 'barcodeValue', 'scanValue', 'scanText']);
    scanDebug('[MANUAL SCAN] request received', {
      bodyKeys: Object.keys(req.body || {}).slice(0, 30),
      partNumber: req.body.partNumber || req.body.partNo || req.body.part || '',
      dealerCode: req.body.dealerCode || req.body.dealer || '',
      scanType: req.body.scanType || req.body.action || req.body.type || '',
      qty: req.body.qty || req.body.quantity || '',
      deviceId: req.body.deviceId || '',
      hasRawScan: Boolean(rawScanInput)
    });
    const parsed = parseRawScan(rawScanInput);
    const explicitPartInput = firstValue(req.body, ['part', 'partNumber', 'partNo', 'sku', 'itemCode']);
    const part = upper(parsed.part || explicitPartInput);
    const normalizedPartNumber = normalizePartNumber(part);
    const requestedDealerCode = upper(req.activeDealerId || req.body.dealerCode || req.body.dealer || parsed.dealerCode || '');
    let validation = null;
    let master = null;
    if (!requestedDealerCode) {
      validation = await masterValidation.validatePartAgainstMaster({
        partNumber: normalizedPartNumber,
        dealerCode: '',
        rawScannedValue: rawScanInput || parsed.rawScan || part,
        logger: SCAN_VERBOSE_LOGS ? console : null
      });
      master = validation.master;
    }

    const dealerCode = requestedDealerCode || upper(master ? master.dealerCode : '');
    const dealer = dealerCode ? await Dealer.findOne({ dealerCode }).lean() : null;
    const auditId = String(req.body.auditId || parsed.auditId || (dealer ? dealer.currentAuditId : '') || '').trim();
    
    // Check if audit is completed - prevent scanning
    if (auditId) {
      const audit = await Audit.findOne({ auditId }).lean();
      if (audit && isCompletedAudit(audit)) {
        return res.status(403).json({ 
          success: false, 
          message: 'Scanning is not allowed for completed audits. Only admin can reopen this audit.',
          auditCompleted: true
        });
      }
    }

    const type = normalizeScanType(req.body.type || req.body.scanType || req.body.action || parsed.type || 'INWARD');
    const timestamp = new Date();
    if (type === 'VERIFICATION') {
      if (!part) return res.status(400).json({ success: false, message: 'Part number is required' });
      const result = await verifyPartOnly({
        rawScan: String(rawScanInput || parsed.rawScan || part),
        partNumber: part,
        dealerCode,
        auditId
      });
      return res.json(result);
    }
    const mobileTime = firstValue(req.body, ['timestamp', 'scanTime', 'scannedAt', 'scanDateTime', 'dateTime', 'createdAt', 'localCreatedAt', 'localTimestamp']);
    scanDebug('[SCAN TIME] web/server scan received', {
      deviceId: req.body.deviceId || '',
      partNumber: part,
      dealerCode,
      scanType: type,
      ...dateDebugPayload({
        serverTime: timestamp,
        mobileTime,
        savedTime: timestamp
      })
    });
    let binLocation = String(firstValue(req.body, ['binLocation', 'bin', 'location']) || parsed.bin || '').trim().toUpperCase();
    const regdNo = upper(firstValue(req.body, ['regdNo', 'regNo', 'registrationNo', 'vehicleRegNo']));
    const jobCardNo = upper(firstValue(req.body, ['jobCardNo', 'jobcardNo', 'jobCard', 'jobNo']));
    let autoDetectedBin = false;
    let binSelectionMode = ['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE'].includes(type) ? 'MANUAL' : '';
    let stockDeductedFromBin = '';
    if (['OUTWARD', 'FITTED'].includes(type)) {
      if (!binLocation) return res.status(400).json({ success: false, message: BIN_REQUIRED_MESSAGE });
      const detected = await autoDetectOutwardBin({ dealerCode, auditId, partNumber: part, binLocation });
      if (!detected || !detected.binLocation) {
        return res.status(409).json({ success: false, message: NO_OUTWARD_STOCK_MESSAGE });
      }
      binLocation = detected.binLocation;
      autoDetectedBin = false;
      binSelectionMode = 'MANUAL';
      stockDeductedFromBin = detected.binLocation;
    }
    const rawPartOnlyManualEntry = sourceLooksManual(req.body)
      && rawScanInput
      && explicitPartInput
      && normalizePartNumber(rawScanInput) === normalizePartNumber(explicitPartInput);
    const rawScanText = rawPartOnlyManualEntry ? '' : String(rawScanInput || parsed.rawScan || '');
    const upiId = extractUpiId(req.body, parsed);
    const upiNo = upiId;
    const upiCode = inventoryUpiCode({
      ...req.body,
      upiCode: upiNo,
      upiNo,
      upiId,
      rawScanString: rawScanText,
      rawScan: rawScanText
    });
    const movementType = inventoryMovementType({ scanType: type, type });
    const entrySource = normalizeSource(
      firstValue(req.body, ['entryMode', 'scanMode', 'scanSource', 'source']),
      rawScanText || upiId ? 'barcode' : 'manual'
    );
    const manualEntryMode = isManualEntryMode(req.body, rawScanText, upiId);
    const qtyInput = firstValue(req.body, ['qty', 'quantity', 'count']);
    const quantityResolution = resolveScanQuantity(parsed, qtyInput);
    const preQty = quantityResolution.quantity;
    scanDebug('[SCAN QTY] API normalized', {
      partNumber: part,
      dealerCode,
      encodedQuantity: parsed.quantityProvided ? parsed.qty : null,
      clientQuantity: qtyInput ?? null,
      resolvedQuantity: preQty,
      quantitySource: quantityResolution.encoded ? 'encoded' : qtyInput !== undefined ? 'request' : 'default'
    });
    if (quantityResolution.error) {
      return res.status(400).json({ success: false, message: quantityResolution.error });
    }
    if (quantityResolution.invalidRequest) {
      return res.status(400).json({ success: false, message: 'Quantity must be numeric.' });
    }
    if (!(Number(preQty) > 0)) {
      return res.status(400).json({ success: false, message: 'Quantity must be greater than zero.' });
    }
    // Check the normalized quantity against the selected physical source bin.
    // A positive balance alone is not enough to authorize a deduction.
    if (['OUTWARD', 'FITTED', 'DAMAGE'].includes(type)) {
      if (!binLocation) return res.status(400).json({ success: false, message: BIN_REQUIRED_MESSAGE });
      const detected = await autoDetectOutwardBin({ dealerCode, auditId, partNumber: part, binLocation, quantity: preQty });
      if (!detected || !detected.binLocation) {
        return res.status(409).json({ success: false, message: NO_OUTWARD_STOCK_MESSAGE });
      }
      binLocation = detected.binLocation;
      autoDetectedBin = false;
      binSelectionMode = 'MANUAL';
      stockDeductedFromBin = detected.binLocation;
    }
    const duplicateIdentityRaw = rawScanText || upiNo;
    const serverSavedStatus = normalizedSyncStatus({
      ...req.body,
      source: entrySource,
      scanMode: req.body.scanMode || (entrySource === 'manual' ? 'Manual' : 'Barcode/Web Scan')
    });
    const trustedUser = req.user || {};
    const requestUser = {
      userId: String(trustedUser.id || trustedUser._id || trustedUser.username || '').trim(),
      loginId: String(trustedUser.username || trustedUser.email || '').trim().toLowerCase(),
      staffName: String(trustedUser.name || trustedUser.username || trustedUser.email || '').trim(),
      userName: String(trustedUser.name || trustedUser.username || trustedUser.email || '').trim()
    };
    const duplicateUserKey = requestUser.userId || requestUser.loginId || requestUser.userName || requestUser.staffName;
    const serverSavedSynced = serverSavedStatus === 'synced';
    const syncKey = String(req.body.syncKey || buildSyncKey({ dealerCode, upiId, partNumber: part, scanType: type, timestamp })).trim();
    const uniqueScanId = scanIdentity({ ...req.body, syncKey }, parsed);
    const manualAddRequestId = manualEntryMode
      ? clean(req.body.manualAddRequestId || uniqueScanId)
      : '';
    const rawUpiHash = duplicatePolicy.rawUpiHash({
      ...req.body,
      dealerCode,
      auditId,
      scanType: type,
      partNumber: part,
      rawScanString: rawScanText,
      upiId,
      upiNo
    });
    const globalUpiKey = duplicatePolicy.globalUpiKey({ ...req.body, rawScanString: rawScanText, upiId, upiNo });
    const qrFingerprint = duplicateIdentityRaw ? makeQrFingerprint({
      ...req.body,
      dealerCode,
      auditId,
      scanType: type,
      partNumber: part,
      upiId,
      rawScanString: rawScanText,
      binLocation,
      userId: requestUser.userId,
      loginId: requestUser.loginId,
      userName: requestUser.userName || requestUser.staffName
    }) : '';
    const finalQrFingerprint = type === 'FITTED' ? '' : (type === 'OUTWARD' && qrFingerprint ? `OUTWARD:${qrFingerprint}` : qrFingerprint);
    const duplicateQuery = duplicateScanFilter(uniqueScanId, finalQrFingerprint, dealerCode, rawScanText, upiNo, binLocation, auditId, duplicateUserKey, type);
    let existing = null;
    let duplicateReason = '';
    let duplicateMessage = '';
    let upiDuplicate = false;
    if (!existing && type === 'FITTED' && regdNo && jobCardNo) {
      existing = await Inventory.findOne(fittedAnyIdentityFilter({ dealerCode, partNumber: part, regdNo, jobCardNo, auditId })).lean();
    } else if (!existing) {
      existing = duplicateQuery ? await Inventory.findOne(duplicateQuery).lean() : null;
    }
    if (!existing && type !== 'VERIFICATION') {
      const backendDuplicate = await findBackendDuplicate({
        ...req.body,
        uniqueScanId,
        scanId: uniqueScanId,
        syncKey,
        rawUpiHash,
        qrFingerprint: finalQrFingerprint,
        partNumber: part,
        dealerCode,
        auditId,
        scanType: type,
        rawScan: rawScanText,
        rawScanString: rawScanText,
        rawUpi: rawScanText,
        upiNo,
        upiId
      });
      if (backendDuplicate) {
        existing = backendDuplicate.existing;
        duplicateReason = backendDuplicate.reason;
        duplicateMessage = backendDuplicate.message;
        upiDuplicate = Boolean(backendDuplicate.upiDuplicate);
      }
    }
    if (!upiDuplicate && existing && movementType !== 'VERIFICATION') {
      const activeFilter = duplicatePolicy.activeUpiDuplicateFilter({
        dealerCode,
        auditId,
        upiCode,
        upiNo,
        upiId,
        rawScanString: rawScanText,
        rawScan: rawScanText
      });
      const activeExisting = activeFilter ? await Inventory.findOne(activeFilter).sort({ timestamp: 1, createdAt: 1 }).lean() : null;
      if (activeExisting) {
        existing = activeExisting;
        upiDuplicate = true;
        duplicateReason = 'Duplicate QR/UPI already scanned';
        duplicateMessage = duplicatePolicy.duplicateUpiMessage(activeExisting);
      }
    }
    if (existing) {
      existing = await backfillDuplicateMrp(existing, {
        partNumber: part,
        rawScanText,
          masterPrice: await getMasterPrice(part, dealerCode, null),
          qty: preQty,
        });
      if (type === 'FITTED') {
        if (booleanFlag(req.body.addFittedQuantity || req.body.confirmAddQuantity)) {
          if (existing.isDeleted === true) {
            return res.status(409).json({ success: false, message: 'Deleted scans must be restored before quantity can be changed.' });
          }
          if (!req.user || auth.normalizeRole(req.user.role) !== 'admin') {
            return res.status(403).json({ success: false, message: 'Admin permission required.' });
          }
          const addQty = numberValue(firstValue(req.body, ['qty', 'quantity', 'count']) || parsed.qty, 1);
          const updated = await updateFittedScanQuantity(existing, addQty, req);
          if (req.io) {
            req.io.emit('scan:saved', publicScan(updated || existing));
            req.io.emit('stats:update');
          }
          return res.json({
            success: true,
            updated: true,
            duplicate: false,
            message: 'Fitted part quantity updated for this vehicle/job card',
            scan: updated || existing
          });
        }
        return res.status(409).json({
          success: false,
          duplicate: true,
          fittedDuplicate: true,
          message: 'This fitted part already exists for this vehicle/job card. Add quantity?',
          scan: existing
        });
      }
      logDuplicateScan({
        ...req.body,
        uniqueScanId,
        scanId: uniqueScanId,
        qrFingerprint: finalQrFingerprint,
        rawUpiHash,
        partNumber: part,
        dealerCode,
        binLocation,
        scanType: type,
        rawScan: rawScanText,
        upiNo
      }, existing).catch(() => undefined);
      if (req.io) {
        req.io.emit('scan:duplicate', publicScan(existing));
        req.io.emit('stats:update');
      }
      return res.status(409).json({
        success: false,
        skipped: true,
        duplicate: true,
        upiDuplicate,
        message: duplicateMessage || `${duplicatePolicy.DUPLICATE_PART_MESSAGE} First scanned by ${existing.userName || existing.staffName || existing.loginId || 'Unknown'}, at ${formatIstDateTime(existing.timestamp) || '-'}, Bin ${existing.binLocation || existing.bin || '-'}.`,
        reason: duplicateReason || duplicatePolicy.DUPLICATE_PART_MESSAGE,
        scan: existing
      });
    }

    if (!validation) {
      validation = await masterValidation.validatePartAgainstMaster({
        partNumber: normalizedPartNumber,
        dealerCode,
        rawScannedValue: rawScanInput || parsed.rawScan || part,
        logger: SCAN_VERBOSE_LOGS ? console : null
      });
      master = validation.master;
    }
    if (!master) {
      await logValidationFailure({
        ...req.body,
        partNumber: part,
        dealerCode,
        auditId,
        rawScan: rawScanText,
        scanType: type,
        source: entrySource,
        defaultScanMode: manualEntryMode ? 'Manual' : 'Barcode/Web Scan',
        originalScanId: uniqueScanId
      }, INVALID_PART_MESSAGE, timestamp).catch(() => undefined);
      return res.status(400).json({ success: false, message: INVALID_PART_MESSAGE });
    }

    if (!part) {
      scanDebug('[MANUAL SCAN] validation failed', { reason: 'Part number is required', parsed });
      return res.status(400).json({ success: false, message: 'Part number is required' });
    }
    if (!isValidPartNumber(part)) {
      scanDebug('[MANUAL SCAN] validation failed', { reason: 'Invalid part number format', part, rawScanInput });
      return res.status(400).json({ success: false, message: 'Invalid part number format' });
    }
    if (['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE'].includes(type) && !binLocation) {
      scanDebug('[MANUAL SCAN] validation failed', { reason: BIN_REQUIRED_MESSAGE, part });
      return res.status(400).json({ success: false, message: BIN_REQUIRED_MESSAGE });
    }
    if (type === 'FITTED' && (!regdNo || !jobCardNo)) {
      const message = 'Regd No and Job Card No are required for fitted parts.';
      scanDebug('[MANUAL SCAN] validation failed', { reason: message, part });
      return res.status(400).json({ success: false, message });
    }
    if (!dealerCode) {
      scanDebug('[MANUAL SCAN] validation failed', { reason: 'Dealer code is required', part });
      return res.status(400).json({ success: false, message: 'Dealer code is required' });
    }
    if (!dealer) {
      scanDebug('[MANUAL SCAN] validation failed', { reason: 'Invalid dealer code', dealerCode, part });
      return res.status(400).json({ success: false, message: 'Valid dealer code is required' });
    }
    if (!VALID_TYPES.includes(type)) {
      scanDebug('[MANUAL SCAN] validation failed', { reason: 'Invalid scan type', type, part, dealerCode });
      return res.status(400).json({ success: false, message: 'Invalid scan type' });
    }
    const role = auth.normalizeRole(req.user?.role, '');
    const roleError = roleScanError(role, type);
    if (roleError) return res.status(403).json({ success: false, message: roleError });

    const qty = preQty;
    const masterPrice = master ? await getMasterPrice(part, dealerCode, master, auditId) : null;
    if (master && masterPriceMissing(masterPrice)) {
      return missingMasterPriceResponse(res, part);
    }
    const valueFields = valuationFields({ masterPrice, master, qty });
    const finalMRP = Number(valueFields.valuationMRP || 0);
    const finalDlc = Number(valueFields.dlc || 0);
    const candidate = {
      part,
      dealerCode,
      auditId,
      rawScan: rawScanText,
      rawScanProvided: Boolean(rawScanInput || parsed.rawScan),
      mrp: finalMRP,
      mrpProvided: finalMRP > 0,
      dlc: finalDlc,
      dlcProvided: finalDlc > 0
    };

    const warnings = await validateScan(candidate, master, timestamp);
    if (!master && manualEntryMode) {
      warnings.push('Manual part saved without master catalogue match');
    }
    let scan;
    try {
      scan = await Inventory.create({
      uniqueScanId,
      scanId: uniqueScanId,
      qrFingerprint: finalQrFingerprint,
      rawUpiHash,
      globalUpiKey,
      part,
      partNumber: part,
      normalizedPartNumber,
      partName: master ? master.partName : String(req.body.partName || ''),
      partDescription: master ? (master.partDescription || master.partName || '') : String(req.body.partDescription || req.body.partName || ''),
      model: master ? master.model : String(req.body.model || ''),
      year: master ? (master.manufacturingYear || master.year) : String(req.body.manufacturingYear || req.body.year || ''),
      manufacturingYear: master ? (master.manufacturingYear || master.year) : String(req.body.manufacturingYear || req.body.year || ''),
      category: resolveCategoryFromMaster(master || { productCategory: req.body.productCategory || req.body.category || '' }),
      productCategory: resolveCategoryFromMaster(master || { productCategory: req.body.productCategory || req.body.category || '' }),
      productGroup: master ? master.productGroup || '' : String(req.body.productGroup || '').toUpperCase(),
      productType: master ? master.productType || '' : String(req.body.productType || '').toUpperCase(),
      superceededBy: master ? master.superceededBy || '' : String(req.body.superceededBy || '').toUpperCase(),
      partGroup: master ? master.partGroup || '' : String(req.body.partGroup || '').toUpperCase(),
      partSubGroup: master ? master.partSubGroup || '' : String(req.body.partSubGroup || '').toUpperCase(),
      gstCategory: master ? master.gstCategory || '' : String(req.body.gstCategory || '').toUpperCase(),
      qty,
      quantity: qty,
      mrp: valueFields.mrp,
      scanMRP: valueFields.scanMRP,
      manualMRP: valueFields.manualMRP,
      valuationMRP: valueFields.valuationMRP,
      valuationSource: valueFields.valuationSource,
      finalInventoryValue: valueFields.finalInventoryValue,
      defaultMRP: valueFields.defaultMRP,
      finalMRP,
      mrpStatus: valueFields.mrpStatus,
      mrpPendingUpdatedAt: valueFields.mrpPendingUpdatedAt,
      currentCatalogueMRP: valueFields.currentCatalogueMRP,
      currentCatalogueDLC: valueFields.currentCatalogueDLC || valueFields.dlc || 0,
      priceHistoryId: valueFields.priceHistoryId,
      pricePeriodFrom: valueFields.pricePeriodFrom,
      pricePeriodTo: valueFields.pricePeriodTo,
      pricePeriodMatched: valueFields.pricePeriodMatched,
      pricePeriodStatus: valueFields.pricePeriodStatus,
      dlc: valueFields.currentCatalogueDLC || valueFields.dlc || 0,
      dlc: finalDlc,
      inwardQuantitySnapshot: type === 'INWARD' ? qty : null,
      inwardDlcSnapshot: type === 'INWARD' ? finalDlc : null,
      inwardLedgerRecordedAt: type === 'INWARD' ? timestamp : null,
      inwardLedgerTransactionRef: type === 'INWARD' ? uniqueScanId : '',
      upiCode,
      bin: binLocation,
      binLocation,
      autoDetectedBin,
      binSelectionMode,
      regdNo,
      jobCardNo,
      movementType,
      activeInventory: type === 'INWARD',
      remainingQty: type === 'INWARD' ? qty : 0,
      isFitted: type === 'FITTED',
      fittedQty: type === 'FITTED' ? qty : 0,
      fittedLocation: type === 'FITTED' ? 'VEHICLE' : '',
      status: type === 'FITTED' ? 'FITTED_PENDING' : type === 'DAMAGE' ? 'DAMAGE_STOCK' : '',
      stockDeductedFromBin,
      type,
      scanType: type,
      upiId,
      upiNo: upiCode || upiNo,
      dealerCode,
      dealerName: dealer ? dealer.dealerName : String(req.body.dealerName || ''),
      auditId,
      rawScan: candidate.rawScan,
      rawScanString: candidate.rawScan,
      rawBarcode: candidate.rawScan,
      rawQR: candidate.rawScan,
      rawUpi: candidate.rawScan,
      source: entrySource,
      scanMode: req.body.scanMode || (isManualSource(entrySource) ? 'Manual' : 'Barcode/Web Scan'),
      deviceId: String(req.body.deviceId || ''),
      deviceName: String(req.body.deviceName || req.body.device || ''),
      userId: requestUser.userId,
      loginId: requestUser.loginId,
      staffName: requestUser.staffName,
      userName: requestUser.userName,
      createdBy: requestUser.userId || requestUser.loginId,
      createdByUsername: requestUser.loginId,
      createdByName: requestUser.userName || requestUser.staffName,
      createdByRole: role,
      role,
      timestamp,
      scanTime: timestamp,
      serverReceivedAt: timestamp,
      mobileReceivedTime: mobileTime || '',
      mobileReceivedTimeUtc: validDate(mobileTime)?.toISOString() || '',
      synced: serverSavedSynced,
      isSynced: serverSavedSynced,
      syncStatus: serverSavedStatus,
      scanStatus: type === 'OUTWARD' ? 'OUTWARD_DONE' : 'ACCEPTED',
      syncError: '',
      syncKey,
      lastManualAddRequestId: manualAddRequestId,
      warnings,
      remarks: warnings.join(', '),
      masterFound: Boolean(master),
      masterMatch: Boolean(master),
      isMasterMatched: Boolean(master),
      overrideBy: warnings.length && req.user ? req.user.username || req.user.name : ''
      });
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      let duplicate = duplicateQuery ? await Inventory.findOne(duplicateQuery).lean() : null;
      if (!duplicate) {
        const backendDuplicate = await findBackendDuplicate({
          ...req.body,
          uniqueScanId,
          scanId: uniqueScanId,
          syncKey,
          rawUpiHash,
          globalUpiKey,
          qrFingerprint: finalQrFingerprint,
          partNumber: part,
          dealerCode,
          auditId,
          scanType: type,
          rawScan: rawScanText,
          rawScanString: rawScanText,
          rawUpi: rawScanText,
          upiNo,
          upiId
        });
          duplicate = backendDuplicate && backendDuplicate.existing;
          upiDuplicate = Boolean(backendDuplicate && backendDuplicate.upiDuplicate);
      }
      if (duplicate) {
        duplicate = await backfillDuplicateMrp(duplicate, {
          partNumber: part,
          rawScanText,
          masterPrice,
          qty,
        });
        logDuplicateScan({
          ...req.body,
          uniqueScanId,
          scanId: uniqueScanId,
          qrFingerprint: finalQrFingerprint,
          rawUpiHash,
          partNumber: part,
          dealerCode,
          binLocation,
          scanType: type,
          rawScan: candidate.rawScan
        }, duplicate).catch(() => undefined);
        if (req.io) {
          req.io.emit('scan:duplicate', publicScan(duplicate));
          req.io.emit('stats:update');
        }
        return res.status(409).json({
          success: false,
          skipped: true,
          duplicate: true,
          upiDuplicate,
          message: upiDuplicate ? duplicatePolicy.duplicateUpiMessage(duplicate) : duplicatePolicy.DUPLICATE_PART_MESSAGE,
          reason: upiDuplicate ? 'Duplicate QR/UPI already scanned' : duplicatePolicy.DUPLICATE_PART_MESSAGE,
          scan: duplicate
        });
      }
      throw error;
    }

    scanDebug('[SCAN TIME] saved PostgreSQL timestamp verified', {
      id: scan._id,
      partNumber: scan.partNumber,
      dealerCode: scan.dealerCode,
      scanType: scan.scanType,
      deviceId: scan.deviceId,
      ...dateDebugPayload({
        serverTime: timestamp,
        mobileTime,
        savedTime: scan.timestamp || scan.createdAt
      })
    });
    scanDebug('[MANUAL SCAN] DB insert success', { id: scan._id, partNumber: scan.partNumber, dealerCode: scan.dealerCode, scanType: scan.scanType, deviceId: scan.deviceId });
    scanDebug('SAVED_VALID_SCAN', { id: scan._id, partNumber: scan.partNumber, dealerCode: scan.dealerCode });
    scanDebug("Matched category:", scan.category || '');
    scanDebug("Matched partDescription:", scan.partDescription || scan.partName || '');
    schedulePostSaveScanMaintenance(scan, req, { incrementalBinHistory: false });
    emitScanUpdate(req, scan).catch((error) => console.warn('[MANUAL SCAN] realtime refresh failed', error.message));
    res.status(201).json({ success: true, scan, warnings, message: type === 'FITTED' ? 'Fitted part saved successfully' : 'Scan saved successfully' });
  } catch (error) {
    console.error('[MANUAL SCAN] save failed', { message: error.message, stack: error.stack });
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
}

function normalizeBluetoothMode(value, fallback = 'Any') {
  const text = clean(value || fallback).toLowerCase();
  if (text === 'inward') return 'Inward';
  if (text === 'outward') return 'Outward';
  if (text === 'verification' || text === 'verify' || text === 'audit') return 'Verification';
  return 'Any';
}

function bluetoothScanTypeFromMode(deviceMode, body = {}) {
  const assigned = normalizeBluetoothMode(deviceMode);
  if (assigned === 'Inward') return 'INWARD';
  if (assigned === 'Outward') return 'OUTWARD';
  if (assigned === 'Verification') return 'VERIFICATION';
  const requested = normalizeBluetoothMode(body.activeMode || body.assignedMode || body.scanMode || body.mode || body.scanType || body.type, '');
  if (requested === 'Inward') return 'INWARD';
  if (requested === 'Outward') return 'OUTWARD';
  if (requested === 'Verification') return 'VERIFICATION';
  const explicit = upper(body.scanType || body.type || body.action);
  if (VALID_TYPES.includes(explicit)) return explicit;
  return 'INWARD';
}

function bluetoothTransactionId(body = {}, deviceId = '') {
  return clean(body.transactionId || body.scanTransactionId || body.scanId || body.uniqueScanId)
    || `BT-${clean(deviceId).replace(/[^a-z0-9_-]+/gi, '-').slice(0, 40) || 'SCANNER'}-${Date.now()}-${randomUUID()}`;
}

function enqueueBluetoothScan(job) {
  const run = bluetoothScanQueue.catch(() => null).then(job);
  bluetoothScanQueue = run.catch(() => null);
  return run;
}

async function rejectBluetoothScan(res, statusCode, payload, logPayload = {}, devicePatch = null) {
  if (logPayload.transactionId) {
    await BluetoothScanLog.create({
      source: 'Bluetooth Scanner',
      scanTime: new Date(),
      ...logPayload
    }).catch(() => null);
  }
  if (devicePatch && logPayload.deviceId) {
    await BluetoothDevice.findOneAndUpdate({ deviceId: logPayload.deviceId }, devicePatch).catch(() => null);
  }
  return res.status(statusCode).json(payload);
}

async function handleBluetoothScan(req, res) {
  const body = req.body || {};
  const deviceId = clean(body.deviceId || body.macAddress || body.device);
  const scanValue = clean(firstValue(body, ['scanValue', 'rawScan', 'rawScanString', 'rawBarcode', 'rawScanValue', 'barcode', 'barcodeValue', 'scanText', 'raw']));
  const transactionId = bluetoothTransactionId(body, deviceId);
  const scanTime = new Date();

  if (!deviceId) {
    return rejectBluetoothScan(res, 400, { success: false, message: 'Bluetooth device ID is required' }, {
      transactionId,
      scanValue,
      scanTime,
      status: 'error',
      errorMessage: 'Bluetooth device ID is required'
    });
  }
  if (!scanValue) {
    return rejectBluetoothScan(res, 400, { success: false, message: 'Scan value is required' }, {
      transactionId,
      deviceId,
      scanValue,
      scanTime,
      status: 'error',
      errorMessage: 'Scan value is required'
    });
  }

  let device = await BluetoothDevice.findOne({ deviceId, isActive: { $ne: false } });
  if (!device) {
    device = await BluetoothDevice.create({
      deviceId,
      deviceName: clean(body.deviceName || body.device || 'Bluetooth Scanner'),
      macAddress: upper(body.macAddress),
      approvalStatus: 'pending',
      connectionStatus: 'connected',
      dealerCode: upper(body.dealerCode),
      lastScanValue: scanValue,
      lastScanAt: scanTime,
      lastError: 'Pending admin approval'
    });
    if (req.io) req.io.emit('bluetooth-devices:update', { deviceId, at: new Date() });
    return rejectBluetoothScan(res, 403, {
      success: false,
      pendingApproval: true,
      message: 'Bluetooth scanner is pending admin approval'
    }, {
      transactionId,
      deviceId,
      deviceName: device.deviceName,
      dealerCode: device.dealerCode,
      scanMode: device.assignedMode,
      scanValue,
      scanTime,
      status: 'rejected',
      errorMessage: 'Pending admin approval'
    });
  }

  const approvalStatus = clean(device.approvalStatus || 'pending').toLowerCase();
  if (approvalStatus !== 'approved') {
    const blocked = approvalStatus === 'blocked' || approvalStatus === 'rejected';
    const errorMessage = blocked ? `Bluetooth scanner ${approvalStatus}` : 'Bluetooth scanner is pending admin approval';
    return rejectBluetoothScan(res, 403, {
      success: false,
      ignored: blocked,
      pendingApproval: approvalStatus === 'pending',
      message: errorMessage
    }, {
      transactionId,
      deviceId,
      deviceName: device.deviceName,
      userId: device.assignedUserId,
      userName: device.assignedUserName,
      dealerCode: device.dealerCode || upper(body.dealerCode),
      scanMode: device.assignedMode,
      scanValue,
      scanTime,
      status: approvalStatus === 'blocked' ? 'blocked' : 'rejected',
      errorMessage
    }, {
      lastScanValue: scanValue,
      lastScanAt: scanTime,
      lastError: errorMessage
    });
  }

  const assignedMode = normalizeBluetoothMode(device.assignedMode);
  const scanType = bluetoothScanTypeFromMode(assignedMode, body);
  const userId = clean(device.assignedUserId || body.userId || body.loginId || (req.user && req.user.id));
  const userName = clean(device.assignedUserName || body.userName || body.staffName || (req.user && (req.user.name || req.user.username)) || userId);
  const dealerCode = upper(body.dealerCode || device.dealerCode);

  await BluetoothScanLog.create({
    transactionId,
    deviceId,
    deviceName: device.deviceName,
    userId,
    userName,
    scanMode: assignedMode,
    dealerCode,
    scanValue,
    scanTime,
    status: 'pending',
    source: 'Bluetooth Scanner'
  });

  const originalBody = req.body;
  req.body = {
    ...body,
    transactionId,
    uniqueScanId: transactionId,
    scanId: transactionId,
    localId: transactionId,
    rawScan: scanValue,
    rawScanString: scanValue,
    rawBarcode: scanValue,
    rawScanValue: scanValue,
    barcode: scanValue,
    barcodeValue: scanValue,
    scanValue,
    scanText: scanValue,
    deviceId,
    deviceName: device.deviceName,
    userId,
    loginId: clean(body.loginId || userId),
    userName,
    staffName: userName,
    dealerCode,
    scanType,
    type: scanType,
    source: 'Bluetooth Scanner',
    scanSource: 'Bluetooth Scanner',
    scanMode: 'Bluetooth Scanner',
    synced: true,
    isSynced: true,
    syncStatus: 'synced'
  };

  const originalStatus = res.status.bind(res);
  const originalJson = res.json.bind(res);
  let responseStatus = res.statusCode || 200;

  res.status = function patchedStatus(code) {
    responseStatus = code;
    return originalStatus(code);
  };

  res.json = function patchedJson(payload) {
    const data = payload && typeof payload === 'object' ? payload : { message: String(payload || '') };
    const ok = responseStatus < 400 && data.success !== false;
    const duplicate = ok && data.duplicate === true;
    const logStatus = ok ? (duplicate ? 'duplicate' : 'accepted') : 'error';
    const errorMessage = ok ? (duplicate ? data.message || 'Duplicate scan skipped' : '') : data.message || 'Bluetooth scan failed';
    const inventoryScanId = data.scan ? clean(data.scan.scanId || data.scan.uniqueScanId || data.scan._id) : '';
    const deviceUpdate = {
      connectionStatus: ok ? 'connected' : 'error',
      lastScanValue: scanValue,
      lastScanAt: scanTime,
      lastError: errorMessage,
      lastConnectedAt: ok ? new Date() : device.lastConnectedAt
    };
    if (ok && dealerCode && !device.dealerCode) deviceUpdate.dealerCode = dealerCode;
    Promise.all([
      BluetoothScanLog.findOneAndUpdate(
        { transactionId },
        { status: logStatus, errorMessage, inventoryScanId },
        { new: true }
      ),
      BluetoothDevice.findOneAndUpdate({ deviceId }, deviceUpdate, { new: true })
    ])
      .catch((error) => console.warn('[BLUETOOTH SCAN] status update failed', error.message))
      .finally(() => {
        if (req.io) {
          req.io.emit('bluetooth-devices:update', { deviceId, transactionId, status: logStatus, at: new Date() });
          req.io.emit('devices:update', { deviceId, at: new Date() });
        }
        data.bluetooth = { transactionId, deviceId, status: logStatus, source: 'Bluetooth Scanner' };
        originalJson(data);
      });
    return res;
  };

  try {
    await saveScanRequest(req, res);
  } finally {
    req.body = originalBody;
  }
}

router.post('/bluetooth', auth.optionalAuth, async (req, res) => {
  return res.status(410).json({ success: false, disabled: true, message: 'Bluetooth scanner features are disabled.' });
});

async function verifyPartRequest(req, res) {
  try {
    const rawScan = firstValue(req.body || {}, ['rawScan', 'rawScanString', 'rawBarcode', 'rawScanValue', 'barcode', 'barcodeValue', 'scanValue', 'scanText', 'value'])
      || firstValue(req.query || {}, ['rawScan', 'rawScanString', 'rawBarcode', 'rawScanValue', 'barcode', 'barcodeValue', 'scanValue', 'scanText', 'value']);
    const parsed = parseRawScan(rawScan);
    const partNumber = upper(parsed.part || firstValue(req.body || {}, ['part', 'partNumber', 'partNo', 'sku', 'itemCode'])
      || firstValue(req.query || {}, ['part', 'partNumber', 'partNo', 'sku', 'itemCode']));
    const dealerCode = normalizeDealerCode(firstValue(req.body || {}, ['dealerCode', 'dealer'])
      || firstValue(req.query || {}, ['dealerCode', 'dealer']));
    const auditId = clean(firstValue(req.body || {}, ['auditId', 'audit'])
      || firstValue(req.query || {}, ['auditId', 'audit']));
    if (!rawScan && !partNumber) return res.status(400).json({ success: false, message: 'Part number is required' });
    const result = await verifyPartOnly({
      rawScan: String(rawScan || parsed.rawScan || partNumber),
      partNumber,
      dealerCode,
      auditId
    });
    return res.json(result);
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

function scanSaveTelemetry(req, res, next) {
  req.scanRequestId = String(req.body?.scanRequestId || '').trim().slice(0, 80) || require('crypto').randomUUID();
  req.scanRequestReceivedAt = performance.now();
  res.setHeader('X-Scan-Request-Id', req.scanRequestId);
  if (process.env.SCAN_PERF_LOGS === 'true') console.info('[SCAN_SAVE_TIMING]', JSON.stringify({ scanRequestId: req.scanRequestId, stage: 'request_received' }));
  res.once('finish', () => {
    if (process.env.SCAN_PERF_LOGS === 'true') console.info('[SCAN_SAVE_TIMING]', JSON.stringify({ scanRequestId: req.scanRequestId, stage: 'response_sent', durationMs: Math.round(performance.now() - req.scanRequestReceivedAt), statusCode: res.statusCode }));
  });
  next();
}

function scanSaveAuthenticated(req, res, next) {
  if (process.env.SCAN_PERF_LOGS === 'true') console.info('[SCAN_SAVE_TIMING]', JSON.stringify({ scanRequestId: req.scanRequestId, stage: 'authentication_complete', durationMs: Math.round(performance.now() - req.scanRequestReceivedAt) }));
  next();
}

async function processScanRequest(req, res) {
  const startedAt = performance.now();
  try {
    const requestedBin = String(req.body?.binLocation ?? req.body?.bin ?? '').trim();
    if (requestedBin.length > 8) return res.status(400).json({ success: false, message: 'Bin Location cannot exceed 8 characters.' });
    const { processScan } = require('../services/ScanProcessingService');
    const result = await processScan({ ...(req.body || {}), scanRequestId: req.scanRequestId }, { req });
    res.setHeader('Server-Timing', `scan;dur=${(performance.now() - startedAt).toFixed(1)}`);
    return res.status(result.httpStatus || (result.success ? 201 : 422)).json(result);
  } catch (error) {
    return res.status(500).json({ success: false, status: 'failed', message: error.message });
  }
}

async function recordAuditCount(req, res) {
  try {
    const body = req.body || {};
    const dealerCode = upper(req.activeDealerId || '');
    const requestedAuditId = String(req.authorizedAuditId || body.auditId || '').trim();
    const partNumber = normalizePartNumber(body.partNumber || body.part || body.normalizedPartNumber || '');
    const binLocation = normalizeBinLocation(body.binLocation || body.bin || '');
    const captureMode = String(body.captureMode || '').trim().toUpperCase();
    const rawScan = String(firstValue(body, ['rawScan', 'rawScanString', 'rawBarcode', 'rawQR']) || '').trim();
    const parsed = parseRawScan(rawScan);
    const uniqueItemKey = String(extractUpiId(body, parsed) || body.upiCode || '').trim().toUpperCase();
    const quantity = Number(body.quantity ?? body.qty);

    if (!dealerCode) return res.status(400).json({ success: false, message: 'Select an active dealer before counting.' });
    const audit = requestedAuditId
      ? await Audit.findOne({ dealerCode, auditId: requestedAuditId }).lean() || await Audit.findById(requestedAuditId).lean()
      : await getActiveAudit({ dealerCode });
    const auditId = String(audit?.auditId || audit?._id || '').trim();
    const auditStatus = upper(audit?.auditStatus || audit?.status || '');
    if (!audit || upper(audit.dealerCode) !== dealerCode || !auditId || !['ACTIVE', 'IN_PROGRESS', 'OPEN'].includes(auditStatus)) {
      return res.status(423).json({
        success: false,
        code: 'AUDIT_NOT_WRITABLE',
        message: 'Changes are allowed only while the selected audit is ACTIVE.'
      });
    }
    if (!isValidPartNumber(partNumber)) return res.status(400).json({ success: false, message: 'Enter a valid part number.' });
    if (!binLocation) return res.status(400).json({ success: false, message: BIN_REQUIRED_MESSAGE });
    if (!['UNIT', 'SNAPSHOT'].includes(captureMode)) return res.status(400).json({ success: false, message: 'Choose a supported audit count method.' });
    if (captureMode === 'UNIT' && !uniqueItemKey) return res.status(422).json({
      success: false, code: 'AUDIT_COUNT_UNIQUE_CODE_REQUIRED',
      message: 'This barcode has no unique item code. Use Manual Entry to enter the verified bin quantity.'
    });
    if (captureMode === 'SNAPSHOT' && (!Number.isFinite(quantity) || quantity < 0)) {
      return res.status(400).json({ success: false, message: 'Verified counted quantity cannot be negative.' });
    }

    await require('../services/DealerBinService').ensureActiveDealerBin(dealerCode, binLocation);
    const partScope = { dealerCode, auditId, partNumber };
    const existingPartEvents = await AuditCountEvent.find(partScope).sort({ timestamp: 1, createdAt: 1 }).lean();
    const partCount = summarizeAuditCounts(existingPartEvents, partScope).get(partNumber);
    const binCount = partCount?.bins.find((item) => item.binLocation === binLocation);
    const requestedMode = captureMode === 'UNIT' ? 'UNIT' : 'MANUAL';
    const actor = req.user || {};

    if (captureMode === 'UNIT') {
      const existingItem = await AuditCountEvent.findOne({ dealerCode, auditId, uniqueItemKey }).lean();
      if (existingItem) {
        if (existingItem.partNumber !== partNumber || existingItem.binLocation !== binLocation) {
          return res.status(409).json({
            success: false, code: 'AUDIT_ITEM_ALREADY_COUNTED',
            message: 'This unique item was already counted under a different part or bin.'
          });
        }
        return res.json({ success: true, duplicate: true, auditCountedQty: partCount?.auditCountedQty || 0 });
      }
    }

    if (binCount?.countMode && binCount.countMode !== requestedMode) {
      return res.status(409).json({
        success: false, code: 'AUDIT_COUNT_METHOD_MISMATCH',
        message: 'This part/bin was counted using a different method. Contact an Admin for a controlled recount.'
      });
    }

    let eventType = captureMode === 'UNIT' ? 'UNIT_CAPTURE' : 'MANUAL_SNAPSHOT';
    let reason = captureMode === 'UNIT' ? 'Verified unique-item audit count' : 'Initial verified manual audit count';
    const previousQty = Number(binCount?.countedQty || 0);
    if (captureMode === 'SNAPSHOT' && binCount) {
      if (previousQty === quantity) return res.json({ success: true, unchanged: true, auditCountedQty: partCount.auditCountedQty });
      if (!auth.isAdminRole(actor.role) || !String(body.reason || '').trim()) {
        return res.status(403).json({
          success: false, code: 'AUDIT_COUNT_CORRECTION_REQUIRED',
          message: 'A changed count requires an Admin correction with a reason.'
        });
      }
      eventType = 'CORRECTION';
      reason = String(body.reason).trim();
    }

    const priorEventsForPart = existingPartEvents;
    const lockedPrice = priorEventsForPart.length
      ? Number(priorEventsForPart[0].dlcSnapshot || 0)
      : Number((await getPricesFromPartMaster([partNumber], dealerCode)).get(partNumber)?.dlc || 0);
    const requestId = String(body.clientScanId || body.uniqueScanId || body.scanId || randomUUID()).trim();
    const eventKey = captureMode === 'UNIT'
      ? `UNIT:${dealerCode}:${auditId}:${uniqueItemKey}`
      : `SNAPSHOT:${dealerCode}:${auditId}:${partNumber}:${binLocation}:${requestId}`;
    const timestamp = new Date();
    const row = {
      eventKey,
      dealerCode,
      auditId,
      partNumber,
      binLocation,
      eventType,
      countMode: requestedMode,
      uniqueItemKey: captureMode === 'UNIT' ? uniqueItemKey : null,
      quantity: captureMode === 'UNIT' ? 1 : quantity,
      dlcSnapshot: Number.isFinite(lockedPrice) ? lockedPrice : 0,
      pricePolicy: PRICE_POLICY,
      reason,
      userId: String(actor.id || actor._id || ''),
      username: String(actor.username || actor.email || ''),
      userRole: String(actor.role || ''),
      approvedByUserId: eventType === 'CORRECTION' ? String(actor.id || actor._id || '') : null,
      approvedByUsername: eventType === 'CORRECTION' ? String(actor.username || actor.email || '') : null,
      approvedAt: eventType === 'CORRECTION' ? timestamp : null,
      timestamp
    };

    let saved;
    try {
      saved = await AuditCountEvent.create(row);
    } catch (error) {
      const duplicate = captureMode === 'UNIT'
        ? await AuditCountEvent.findOne({ dealerCode, auditId, uniqueItemKey }).lean()
        : await AuditCountEvent.findOne({ eventKey }).lean();
      if (!duplicate) throw error;
      return res.json({ success: true, duplicate: true, auditCountedQty: partCount?.auditCountedQty || 0 });
    }

    const allCountEvents = await AuditCountEvent.find(partScope).sort({ timestamp: 1, createdAt: 1 }).lean();
    const updatedCount = summarizeAuditCounts(allCountEvents, partScope).get(partNumber);
    invalidateInventoryCaches({ dealerCode, auditId }, ['audit-count', 'report']);
    return res.status(201).json({
      success: true,
      eventId: String(saved.id || saved._id || ''),
      eventType,
      auditCountedQty: updatedCount?.auditCountedQty || 0,
      auditCountDlc: updatedCount?.dlcSnapshot || 0,
      pricePolicy: PRICE_POLICY
    });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, code: error.code, message: error.message || 'Audit count could not be saved.' });
  }
}

router.get('/verify', auth.requireAuth, verifyPartRequest);
router.post('/verify', auth.requireAuth, verifyPartRequest);

async function duplicateCheckHandler(req, res) {
  try {
    const rawScanInput = firstValue(req.body, ['rawScan', 'rawScanString', 'rawBarcode', 'rawScanValue', 'barcode', 'barcodeValue', 'scanValue', 'scanText']);
    const parsed = parseRawScan(rawScanInput);
    const explicitPartInput = firstValue(req.body, ['part', 'partNumber', 'partNo', 'sku', 'itemCode']);
    const part = upper(parsed.part || explicitPartInput);
    const dealerCode = normalizeDealerCode(req.body.dealerCode || req.body.dealer || parsed.dealerCode || '');
    const dealer = dealerCode ? await Dealer.findOne({ dealerCode }).lean() : null;
    const auditId = String(req.body.auditId || parsed.auditId || (dealer ? dealer.currentAuditId : '') || '').trim();
    const scanType = normalizeScanType(req.body.type || req.body.scanType || req.body.action || parsed.type || 'INWARD');
    const upiId = extractUpiId(req.body, parsed);
    const rawScanText = String(rawScanInput || parsed.rawScan || '').trim();
    const duplicate = await findBackendDuplicate({
      ...req.body,
      partNumber: part,
      part,
      dealerCode,
      auditId,
      scanType,
      type: scanType,
      rawScan: rawScanText,
      rawScanString: rawScanText,
      rawBarcode: rawScanText,
      rawUpi: rawScanText,
      upiId,
      upiNo: upiId
    }, { skipBusinessRule: true });

    if (!duplicate || !duplicate.existing) {
      return res.json({ success: true, duplicate: false });
    }

    const scan = publicScan(duplicate.existing);
    const message = duplicatePolicy.duplicateUpiMessage(duplicate.existing);
    const reason = duplicate.reason || 'Duplicate QR/UPI already scanned';
    return res.json({
      success: true,
      duplicate: true,
      upiDuplicate: duplicate.upiDuplicate !== false,
      reason,
      message,
      scan,
      existing: scan,
      binLocation: scan.binLocation || scan.bin || '',
      partNumber: scan.partNumber || scan.part || '',
      dealerCode: scan.dealerCode || dealerCode,
      auditId: scan.auditId || auditId,
      scannedAt: scan.timestamp || scan.scanTime || scan.createdAt || ''
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

async function smartBinCheckHandler(req, res) {
  try {
    const suggestion = await smartBinSuggestionForScan(req.body || {});
    return res.json({
      success: true,
      ...suggestion
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to check smart bin suggestion'
    });
  }
}

router.post('/duplicate-check', auth.requireAuth, duplicateCheckHandler);
router.post('/check-duplicate', auth.requireAuth, duplicateCheckHandler);
router.post('/smart-bin-check', auth.requireAuth, smartBinCheckHandler);
router.post('/audit-count', auth.requireAuth, recordAuditCount);

router.post('/process', scanSaveTelemetry, auth.requireAuth, scanSaveAuthenticated, processScanRequest);
router.post('/process-scan', scanSaveTelemetry, auth.requireAuth, scanSaveAuthenticated, processScanRequest);
router.post('/scan', scanSaveTelemetry, auth.requireAuth, scanSaveAuthenticated, processScanRequest);
router.post('/manual', scanSaveTelemetry, auth.requireAuth, scanSaveAuthenticated, processScanRequest);
router.post('/', scanSaveTelemetry, auth.requireAuth, scanSaveAuthenticated, processScanRequest);
router.patch('/:scanId/details', auth.requireAuth, requireScanModification, updateScanDetails);
router.delete('/:scanId', auth.requireAuth, requireScanModification, async (req, res) => {
  try {
    const result = await scanModification.softDeleteScans(scanLookupFilter(req.params.scanId, req.activeDealerId), req);
    if (!result.deletedCount) return res.status(404).json({ success: false, message: 'Scan record not found' });
    await refreshInventoryUpiScopes(result.rows);
    invalidateInventoryCaches({}, ['scan', 'report', 'dashboard']);
    return res.json({ success: true, deletedCount: result.deletedCount });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});
router.patch('/:scanId/mrp', auth.requireAuth, auth.requireAdmin, updateManualMrp);
router.post('/:scanId/mark-outward', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const requestedQty = Number(req.body.quantity);
    if (!Number.isFinite(requestedQty) || requestedQty <= 0) {
      return res.status(400).json({ success: false, message: 'Outward quantity must be greater than zero.' });
    }

    const result = await withDatabaseTransaction(async () => {
      const sourceScan = await Inventory.findOne(scanLookupFilter(req.params.scanId, req.activeDealerId)).lean();
      if (!sourceScan) {
        const error = new Error('Scan record not found');
        error.status = 404;
        throw error;
      }
      if (sourceScan.isDeleted === true || movementTypeValue(sourceScan) !== 'INWARD') {
        const error = new Error('Only active inward scans can be marked outward.');
        error.status = 409;
        throw error;
      }

      const partNumber = normalizePartNumber(sourceScan.normalizedPartNumber || sourceScan.partNumber || sourceScan.part || '');
      const binLocation = upper(sourceScan.binLocation || sourceScan.bin || '');
      if (!partNumber || !binLocation || !sourceScan.dealerCode || !sourceScan.auditId) {
        const error = new Error('Part, bin, dealer, and audit details are required to mark stock outward.');
        error.status = 400;
        throw error;
      }

      const stock = await availableInwardStock({
        dealerCode: sourceScan.dealerCode,
        auditId: sourceScan.auditId,
        partNumber
      });
      const binStock = stock.bins.find((bin) => bin.binLocation === binLocation);
      const availableQty = Math.min(Number(binStock?.availableQty || 0), remainingQtyValue(sourceScan));
      if (requestedQty > availableQty) {
        const error = new Error(`Only ${availableQty} unit(s) of ${partNumber} are available in bin ${binLocation}.`);
        error.status = 409;
        throw error;
      }

      const { processScan } = require('../services/ScanProcessingService');
      const processed = await processScan(buildScanHistoryOutwardMovement(
        sourceScan,
        requestedQty,
        req.user || {}
      ), { req, scanHistoryOutward: true });
      if (!processed.success || !processed.scan) {
        const error = new Error(processed.message || 'Unable to record the outward movement.');
        error.status = processed.httpStatus || 409;
        throw error;
      }
      const remainingQty = availableQty - requestedQty;
      await Inventory.updateOne({ _id: sourceScan._id }, { $set: {
        remainingQty,
        activeInventory: remainingQty > 0
      } });
      return { movement: processed.scan, remainingQty };
    });

    invalidateInventoryCaches({
      dealerCode: result.movement.dealerCode,
      auditId: result.movement.auditId
    }, ['stock', 'reconciliation']);
    if (req.io && typeof req.io.emit === 'function') {
      const event = {
        reason: 'scan-history-outward',
        dealerCode: result.movement.dealerCode,
        auditId: result.movement.auditId
      };
      req.io.emit('stats:update');
      req.io.emit('inventory:update', event);
      req.io.emit('reports:update', event);
    }
    return res.json({
      success: true,
      scan: publicScan(result.movement),
      remainingQty: result.remainingQty,
      message: `${requestedQty} unit(s) of ${result.movement.partNumber} marked outward from bin ${result.movement.binLocation}.`
    });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message || 'Unable to mark stock outward.' });
  }
});
router.post('/:scanId/fitted-status', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const result = await withDatabaseTransaction(async () => {
      const scan = await Inventory.findOne(scanLookupFilter(req.params.scanId, req.activeDealerId)).lean();
      if (!scan) {
        const error = new Error('Scan record not found');
        error.status = 404;
        throw error;
      }
      if (movementTypeValue(scan) !== 'FITTED') {
        const error = new Error('Only FITTED scans can change fitted status.');
        error.status = 409;
        throw error;
      }
      if (fittedStock.fittedStatus(scan) !== 'FITTED_PENDING') {
        const error = new Error(`Fitted scan is already ${fittedStock.fittedStatus(scan)}.`);
        error.status = 409;
        throw error;
      }
      const requested = String(req.body.status || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
      const statusMap = { BILLED: 'BILLED', RETURNED: 'RETURNED_TO_BIN', RETURNED_TO_BIN: 'RETURNED_TO_BIN', CANCELLED: 'CANCELLED' };
      const status = statusMap[requested];
      if (!status) {
        const error = new Error('Status must be BILLED, RETURNED_TO_BIN, or CANCELLED.');
        error.status = 400;
        throw error;
      }
      const returnedToBin = upper(req.body.returnedToBin || req.body.binLocation || req.body.bin || scan.stockDeductedFromBin || scan.binLocation || scan.bin || '');
      if (status !== 'BILLED' && !returnedToBin) {
        const error = new Error('Select the bin receiving the returned part.');
        error.status = 400;
        throw error;
      }
      const now = new Date();
      const update = {
        status,
        fittedStatus: status,
        fittedStatusUpdatedAt: now,
        fittedStatusUpdatedBy: String(req.user?.username || req.user?.name || req.user?.email || req.user?.id || ''),
        fittedStatusReason: String(req.body.reason || req.body.remarks || '').trim()
      };
      if (status === 'BILLED') update.billedAt = now;
      if (status !== 'BILLED') {
        update.returnedAt = now;
        update.returnedToBin = returnedToBin;
      }
      const updated = await scanModification.updateScan(scan, { $set: update }, req, {
        action: `FITTED_${status}`,
        reason: req.body.reason || `Fitted part status changed to ${status}`,
        remarks: req.body.remarks || ''
      });
      let returnScan = null;
      if (status !== 'BILLED') {
        const quantity = fittedStock.fittedQuantity(scan);
        returnScan = await Inventory.create({
          uniqueScanId: randomUUID(),
          globalUpiKey: `FITTED_RETURN:${randomUUID()}`,
          sourceFittedScanId: String(scan._id || scan.uniqueScanId || scan.scanId || ''),
          part: scan.part || scan.partNumber,
          partNumber: scan.partNumber || scan.part,
          normalizedPartNumber: scan.normalizedPartNumber || scan.partNumber || scan.part,
          rawScan: scan.rawScan || scan.rawScanString || '',
          rawScanString: scan.rawScanString || scan.rawScan || '',
          rawUpi: scan.rawUpi || scan.rawScan || scan.rawScanString || '',
          upiCode: scan.upiCode || '',
          upiNo: scan.upiNo || '',
          upiId: scan.upiId || '',
          dealerCode: scan.dealerCode,
          dealerName: scan.dealerName,
          auditId: scan.auditId,
          scanType: 'FITTED_RETURN',
          type: 'FITTED_RETURN',
          movementType: 'FITTED_RETURN',
          action: status === 'CANCELLED' ? 'FITTED CANCELLED / RETURNED' : 'FITTED RETURN',
          qty: quantity,
          quantity,
          binLocation: returnedToBin,
          bin: returnedToBin,
          sourceBin: scan.stockDeductedFromBin || scan.binLocation || scan.bin || '',
          stockDeductedFromBin: scan.stockDeductedFromBin || scan.binLocation || scan.bin || '',
          regdNo: scan.regdNo || '',
          jobCardNo: scan.jobCardNo || '',
          status,
          fittedStatus: status,
          isFitted: false,
          fittedQty: 0,
          activeInventory: false,
          remainingQty: 0,
          scanStatus: 'ACCEPTED',
          syncStatus: 'synced',
          synced: true,
          isSynced: true,
          userId: String(req.user?.id || req.user?._id || ''),
          loginId: String(req.user?.username || req.user?.email || ''),
          userName: String(req.user?.name || req.user?.username || req.user?.email || ''),
          staffName: String(req.user?.name || req.user?.username || req.user?.email || ''),
          role: String(req.user?.role || ''),
          createdBy: String(req.user?.id || req.user?._id || req.user?.username || ''),
          createdByUsername: String(req.user?.username || req.user?.email || ''),
          createdByName: String(req.user?.name || req.user?.username || req.user?.email || ''),
          createdByRole: String(req.user?.role || ''),
          deviceId: String(scan.deviceId || ''),
          timestamp: now,
          scanTime: now,
          createdAt: now
        });
      }
      return { updated, returnScan };
    });
    const publicRow = publicScan(result.updated);
    const publicReturn = result.returnScan ? publicScan(result.returnScan) : null;
    invalidateInventoryCaches(scanDashboardScope(publicRow), ['price']);
    if (req.io) {
      const payload = { reason: `fitted-status-${String(result.updated.status).toLowerCase()}`, scan: publicRow, returnScan: publicReturn, dealerCode: publicRow.dealerCode || '', auditId: publicRow.auditId || '', at: new Date() };
      req.io.emit('scan:modified', { action: `FITTED_${result.updated.status}`, scan: publicRow });
      req.io.emit('inventory:update', payload);
      req.io.emit('reports:update', payload);
      req.io.emit('stats:update');
    }
    return res.json({ success: true, scan: publicRow, returnScan: publicReturn, message: `Fitted part marked ${result.updated.status}.` });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});
router.post('/:scanId/restore', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const scan = await scanModification.restoreScan(req.params.scanId, req);
    return res.json({ success: true, scan: publicScan(scan), message: 'Scan restored successfully.' });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});
router.post('/sync', auth.requireAuth, async (req, res) => {
  try {
    const incoming = Array.isArray(req.body.scans) ? req.body.scans : [];
    const trustedUserId = String(req.user?.id || '').trim();
    const trustedUsername = String(req.user?.username || req.user?.email || '').trim().toLowerCase();
    const trustedUserName = String(req.user?.name || req.user?.username || '').trim();
    const trustedRole = auth.normalizeRole(req.user?.role);
    const failed = [];
    const saved = [];
    const verificationResults = [];
    let skipped = 0;

    for (const item of incoming) {
      try {
        const rawScanInput = firstValue(item, ['rawScan', 'rawScanString', 'rawBarcode', 'rawScanValue', 'barcode', 'barcodeValue', 'scanValue', 'scanText', 'raw']);
        const parsed = parseRawScan(rawScanInput || item.part);
        const part = upper(parsed.part || firstValue(item, ['part', 'partNo', 'partNumber', 'sku', 'itemCode']));
        const normalizedPartNumber = normalizePartNumber(part);
        const master = part ? await findMasterPart(normalizedPartNumber, item.dealerCode || parsed.dealerCode) : null;

        const dealerCode = upper(item.dealerCode || item.dealer || parsed.dealerCode || (master ? master.dealerCode : ''));
        const type = normalizeScanType(item.type || item.scanType || item.action || parsed.type || 'INWARD');
        const timestamp = scanTimestamp(item);
        const binLocation = String(firstValue(item, ['binLocation', 'bin', 'location']) || parsed.bin || '').trim().toUpperCase();
        const upiId = extractUpiId(item, parsed);
        const upiNo = upiId;
        const rawScanText = String(rawScanInput || parsed.rawScan || part);
        const entrySource = normalizeSource(
          firstValue(item, ['entryMode', 'scanMode', 'scanSource', 'source']),
          rawScanText || upiId ? 'barcode' : 'mobile'
        );
        const manualEntryMode = isManualEntryMode(item, rawScanText, upiId, 'mobile');
        const syncKey = String(item.syncKey || buildSyncKey({ dealerCode, upiId, partNumber: part, scanType: type, timestamp })).trim();
        const uniqueScanId = scanIdentity({ ...item, syncKey }, parsed);
        const dealer = dealerCode ? await Dealer.findOne({ dealerCode }).lean() : null;
        const auditId = String(item.auditId || (dealer ? dealer.currentAuditId : '') || '').trim();
        const qtyInput = firstValue(item, ['qty', 'quantity', 'count']);
        const quantityResolution = resolveScanQuantity(parsed, qtyInput);
        const finalQty = quantityResolution.quantity;
        if (quantityResolution.error) {
          failed.push({ uniqueScanId, message: quantityResolution.error, item });
          continue;
        }
        if (quantityResolution.invalidRequest) {
          failed.push({ uniqueScanId, message: 'Quantity must be numeric.', item });
          continue;
        }
        if (!(Number(finalQty) > 0)) {
          failed.push({ uniqueScanId, message: 'Quantity must be greater than zero.', item });
          continue;
        }
        if (type === 'VERIFICATION') {
          verificationResults.push(await verifyPartOnly({
            rawScan: rawScanText,
            partNumber: part,
            dealerCode,
            auditId
          }));
          continue;
        }
        const qrFingerprint = makeQrFingerprint({
          ...item,
          dealerCode,
          auditId,
          scanType: type,
          partNumber: part,
          upiId,
          rawScanString: rawScanText,
          binLocation,
          userId: item.userId || item.loginId || '',
          loginId: item.loginId || item.userId || '',
          userName: item.userName || item.staffName || ''
        });
        const rawUpiHash = duplicatePolicy.rawUpiHash({
          ...item,
          dealerCode,
          auditId,
          scanType: type,
          partNumber: part,
          rawScanString: rawScanText,
          upiId,
          upiNo
        });
        const globalUpiKey = duplicatePolicy.globalUpiKey({ ...item, rawScanString: rawScanText, upiId, upiNo });
        const masterPrice = master ? await getMasterPrice(part, dealerCode, master, auditId) : null;
        if (master && masterPriceMissing(masterPrice)) {
          failed.push({ uniqueScanId, message: MISSING_PART_MASTER_PRICE_MESSAGE, item });
          continue;
        }
        const valueFields = valuationFields({ masterPrice, master, qty: finalQty });
        const finalDlc = Number(valueFields.dlc || 0);
        let finalBinLocation = binLocation;
        let autoDetectedBin = false;
        let binSelectionMode = ['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE'].includes(type) ? 'MANUAL' : '';
        let stockDeductedFromBin = '';
        if (['OUTWARD', 'FITTED', 'DAMAGE'].includes(type)) {
          if (!binLocation) {
            failed.push({ uniqueScanId, message: BIN_REQUIRED_MESSAGE, item });
            continue;
          }
          const detected = await autoDetectOutwardBin({ dealerCode, auditId, partNumber: part, binLocation, quantity: finalQty });
          if (!detected || !detected.binLocation) {
            failed.push({ uniqueScanId, message: NO_OUTWARD_STOCK_MESSAGE, item });
            continue;
          }
          finalBinLocation = detected.binLocation;
          autoDetectedBin = false;
          binSelectionMode = 'MANUAL';
          stockDeductedFromBin = detected.binLocation;
        }
        const duplicateUserKey = String(item.userId || item.loginId || item.userName || item.staffName || '').trim();
        const duplicateQuery = duplicateScanFilter(uniqueScanId, qrFingerprint, dealerCode, rawScanText, upiNo, finalBinLocation, auditId, duplicateUserKey, type);
        const duplicate = duplicateQuery ? await Inventory.findOne(duplicateQuery).lean() : null;
        const backendDuplicate = duplicate ? null : await findBackendDuplicate({
          ...item,
          uniqueScanId,
          scanId: uniqueScanId,
          syncKey,
          rawUpiHash,
          globalUpiKey,
          qrFingerprint,
          partNumber: part,
          dealerCode,
          auditId,
          scanType: type,
          rawScan: rawScanText,
          rawScanString: rawScanText,
          rawUpi: rawScanText,
          upiNo,
          upiId
        });
        const duplicateRecord = duplicate || (backendDuplicate && backendDuplicate.existing);
        if (duplicateRecord) {
          await logDuplicateScan({
            ...item,
            uniqueScanId,
            scanId: uniqueScanId,
            qrFingerprint,
            rawUpiHash,
            partNumber: part,
            dealerCode,
            binLocation: finalBinLocation,
            scanType: type,
            rawScan: rawScanText,
            upiNo
          }, duplicateRecord, backendDuplicate?.reason || duplicatePolicy.DUPLICATE_PART_MESSAGE);
          skipped += 1;
          failed.push({
            uniqueScanId,
            message: backendDuplicate?.message || duplicatePolicy.DUPLICATE_PART_MESSAGE,
            duplicate: true,
            upiDuplicate: Boolean(backendDuplicate?.upiDuplicate)
          });
          continue;
        }
        const warnings = [];

        if (!part) warnings.push('Part number missing');
        if (part && !isValidPartNumber(part)) warnings.push('Invalid part number format');
        if (['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE'].includes(type) && !finalBinLocation) warnings.push(BIN_REQUIRED_MESSAGE);
        if (!dealerCode) warnings.push('Dealer code missing');
        if (dealerCode && !dealer) warnings.push('Valid dealer code is required');
        if (!VALID_TYPES.includes(type)) warnings.push('Invalid scan type');
        if (!master) warnings.push(INVALID_PART_MESSAGE);
        if (master && !master.activeStatus) warnings.push('Inactive part');

        if (!part || !isValidPartNumber(part) || (['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE'].includes(type) && !finalBinLocation) || !dealerCode || !dealer || !VALID_TYPES.includes(type) || !master) {
          failed.push({ uniqueScanId, message: warnings.join(', ') });
          continue;
        }

        const scan = await Inventory.create({
          uniqueScanId,
          scanId: uniqueScanId,
          qrFingerprint,
          rawUpiHash,
          globalUpiKey,
          part,
          partNumber: part,
          normalizedPartNumber,
          partName: master && master.partName ? master.partName : String(item.partDescription || item.partName || ''),
          partDescription: master ? (master.partDescription || master.partName || '') : String(item.partDescription || item.partName || ''),
          model: master && master.model ? master.model : String(item.model || ''),
          year: master && (master.manufacturingYear || master.year) ? (master.manufacturingYear || master.year) : String(item.manufacturingYear || item.year || ''),
          manufacturingYear: master && (master.manufacturingYear || master.year) ? (master.manufacturingYear || master.year) : String(item.manufacturingYear || item.year || ''),
          category: resolveCategoryFromMaster(master || { productCategory: item.productCategory || item.category || '' }),
          productCategory: resolveCategoryFromMaster(master || { productCategory: item.productCategory || item.category || '' }),
          productGroup: master ? master.productGroup || '' : String(item.productGroup || '').toUpperCase(),
          productType: master ? master.productType || '' : String(item.productType || '').toUpperCase(),
          superceededBy: master ? master.superceededBy || '' : String(item.superceededBy || '').toUpperCase(),
          partGroup: master ? master.partGroup || '' : String(item.partGroup || '').toUpperCase(),
          partSubGroup: master ? master.partSubGroup || '' : String(item.partSubGroup || '').toUpperCase(),
          gstCategory: master ? master.gstCategory || '' : String(item.gstCategory || '').toUpperCase(),
          qty: finalQty,
          quantity: finalQty,
          mrp: valueFields.mrp,
          scanMRP: valueFields.scanMRP,
          manualMRP: valueFields.manualMRP,
          valuationMRP: valueFields.valuationMRP,
          valuationSource: valueFields.valuationSource,
          finalInventoryValue: valueFields.finalInventoryValue,
          finalMRP: valueFields.finalMRP,
          defaultMRP: valueFields.defaultMRP,
          currentCatalogueMRP: valueFields.currentCatalogueMRP,
          currentCatalogueDLC: valueFields.currentCatalogueDLC || valueFields.dlc || 0,
          mrpStatus: valueFields.mrpStatus,
          mrpPendingUpdatedAt: valueFields.mrpPendingUpdatedAt,
          priceHistoryId: valueFields.priceHistoryId,
          pricePeriodFrom: valueFields.pricePeriodFrom,
          pricePeriodTo: valueFields.pricePeriodTo,
          pricePeriodMatched: valueFields.pricePeriodMatched,
          pricePeriodStatus: valueFields.pricePeriodStatus,
          dlc: valueFields.currentCatalogueDLC || valueFields.dlc || 0,
          dlc: finalDlc,
          inwardQuantitySnapshot: type === 'INWARD' ? finalQty : null,
          inwardDlcSnapshot: type === 'INWARD' ? finalDlc : null,
          inwardLedgerRecordedAt: type === 'INWARD' ? timestamp : null,
          inwardLedgerTransactionRef: type === 'INWARD' ? uniqueScanId : '',
          bin: finalBinLocation,
          binLocation: finalBinLocation,
          autoDetectedBin,
          binSelectionMode,
          stockDeductedFromBin,
          type,
          scanType: type,
          upiId,
          upiNo,
          dealerCode,
          dealerName: dealer ? dealer.dealerName : String(item.dealerName || ''),
          auditId,
          rawScan: rawScanText,
          rawScanString: rawScanText,
          rawUpi: String(item.rawUpi || rawScanText),
          source: entrySource,
          deviceId: String(item.deviceId || req.body.deviceId || ''),
          userId: trustedUserId,
          loginId: trustedUsername,
          staffName: trustedUserName,
          createdBy: trustedUserId,
          createdByUsername: trustedUsername,
          createdByName: trustedUserName,
          createdByRole: trustedRole,
          role: trustedRole,
          timestamp,
          synced: true,
          isSynced: true,
          scanStatus: type === 'OUTWARD' ? 'OUTWARD_DONE' : 'ACCEPTED',
          syncStatus: 'synced',
          syncError: '',
          syncKey,
          warnings,
          remarks: warnings.join(', '),
          masterFound: Boolean(master),
          masterMatch: Boolean(master),
          isMasterMatched: Boolean(master)
        });
        scanDebug('saved valid sync scan', {
          id: scan._id,
          partNumber: scan.partNumber,
          dealerCode: scan.dealerCode,
          category: scan.category || '',
          partDescription: scan.partDescription || scan.partName || ''
        });
        saved.push(scan);
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          skipped += 1;
          const activeFilter = duplicatePolicy.activeUpiDuplicateFilter(item);
          const existing = activeFilter ? await Inventory.findOne(activeFilter).sort({ timestamp: 1, createdAt: 1 }).lean() : null;
          failed.push({
            message: existing ? duplicatePolicy.duplicateUpiMessage(existing) : 'Duplicate scan skipped',
            duplicate: true,
            upiDuplicate: Boolean(existing),
            item
          });
        } else {
          failed.push({ message: error.message, item });
        }
      }
    }

    if (saved.length) {
      saved.forEach((scan) => invalidateInventoryCaches(scanDashboardScope(scan)));
      await emitScanUpdate(req, saved[saved.length - 1]);
    }

    const [pending, totalSynced] = await Promise.all([
      Inventory.countDocuments({ synced: false }),
      Inventory.countDocuments({ synced: true })
    ]);

    res.json({
      success: true,
      lastSyncTime: new Date(),
      totalSynced,
      syncedNow: saved.length,
      pending,
      failed: failed.length,
      failedItems: failed,
      skippedDuplicates: skipped,
      verificationResults
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

async function scanInventorySummary(query = {}, req = {}) {
  const scope = { dealerCode: query.dealerCode, auditId: query.auditId };
  if (scope.dealerCode && !scope.auditId) {
    const audit = await getActiveAudit({ dealerCode: scope.dealerCode });
    if (!audit) return { scanRows: 0, uniqueParts: 0, netAvailableQuantity: 0 };
    scope.auditId = clean(audit.auditId || audit._id);
  }
  const filter = applyScanVisibility(req, applyTestScanMode(buildListQuery(scope), query.testScanMode || 'real'));
  const records = await Inventory.find(filter).select('partNumber normalizedPartNumber part qty quantity scanType type movementType fittedQty status fittedStatus isDeleted deletedAt isDuplicate masterFound masterMatch isMasterMatched scanStatus syncStatus timestamp uniqueScanId scanId upiNo upiId dealerCode auditId binLocation bin rawScanString').lean();
  const totals = reportTotals(applyMovementCountRules(uniqueReportScans(records)));
  return {
    scanRows: totals.scanRows,
    uniqueParts: totals.uniqueParts,
    netAvailableQuantity: totals.totalDealerStockQty
  };
}

router.get('/part-summary', auth.requireAuth, async (req, res) => {
  try {
    return res.json({ success: true, ...(await loadPartStock(req.query)) });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/resolve-code', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = normalizeDealerCode(req.query.dealerCode);
    const audit = await getActiveAudit({ dealerCode });
    const decoded = await require('../services/ScannedCodeService').resolveScannedCode(req.query.rawValue, req.query.barcodeFormat, dealerCode);
    if (!decoded.success) return res.status(422).json({ success: false, message: decoded.message,
      rawValue: decoded.rawValue, extractedPartNumber: decoded.partNumber || '', reason: decoded.reason,
      failureReason: decoded.failureReason || decoded.message });
    const stockEligibility = decoded.identityKind === 'SKU' && audit
      ? await require('../services/SkuStockService').loadSkuStockEligibility({ dealerCode, auditId: clean(audit.auditId || audit._id), partNumber: decoded.partNumber }) : null;
    const defaultQuantity = defaultQuantityFromMoq(decoded.price?.moq || decoded.price?.masterRecord?.moq);
    return res.json({ success: true, parsedCode: { ...decoded, price: undefined, defaultQuantity },
      master: decoded.price?.masterRecord ? { ...decoded.price.masterRecord, defaultQuantity } : undefined,
      binOptions: stockEligibility?.binOptions || [], stockEligibility });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

async function setScanBin(req, res, { create = false } = {}) {
  try {
    const dealerCode = normalizeDealerCode(req.body.dealerCode);
    const binLocation = upper(req.body.binLocation);
    if (!dealerCode || dealerCode === 'ALL' || !binLocation || binLocation.length > 100 || /[\r\n\t]/.test(binLocation)
      || ['NULL', 'UNDEFINED'].includes(binLocation)) {
      return res.status(400).json({ success: false, valid: false, message: 'Enter a valid bin location.' });
    }
    const scanType = upper(req.body.scanType || req.body.type || 'INWARD');
    const result = await require('../services/DealerBinService').ensureActiveDealerBin(dealerCode, binLocation, {
      createForInward: create && scanType === 'INWARD',
      reactivateForInward: create && scanType === 'INWARD'
    });
    return res.json({ success: true, valid: true, binLocation, created: result.created,
      reactivated: result.reactivated,
      message: result.created ? `Bin ${binLocation} created and ready for inward scan`
        : result.reactivated ? `Bin ${binLocation} restored and ready for inward scan`
          : `Authorized bin ${binLocation} ready` });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, valid: false, message: error.message });
  }
}

router.post('/set-bin', auth.requireAuth, (req, res) => setScanBin(req, res));
router.post('/create-bin', auth.requireAuth, (req, res) => setScanBin(req, res, { create: true }));

// Scanner confirmation is the explicit operator action that may create or
// restore an INWARD bin. Keep mutations on POST and reuse the central,
// dealer-locked bin service so concurrent scanners cannot create duplicates.
async function resolveScanBin(req, res) {
  try {
    const dealerCode = normalizeDealerCode(req.body.dealerCode);
    const binLocation = upper(req.body.binLocation);
    if (!dealerCode || dealerCode === 'ALL' || !binLocation || binLocation.length > 100 || /[\r\n\t]/.test(binLocation)
      || ['NULL', 'UNDEFINED'].includes(binLocation)) {
      return res.status(400).json({ success: false, valid: false, message: 'Enter a valid bin location.' });
    }
    const scanType = upper(req.body.scanType || req.body.type || 'INWARD');
    if (scanType !== 'INWARD') return setScanBin(req, res);

    const bins = require('../services/DealerBinService');
    const existing = await Bin.findOne({ dealerCode, binCode: binLocation }).lean();
    if (existing && existing.active !== false && !existing.isArchived) {
      res.set('Cache-Control', 'private, no-store');
      return res.json({ success: true, valid: true, binLocation, created: false, reactivated: false,
        message: `Bin ${binLocation} Active – Ready for Scan` });
    }
    const needsMutation = !existing || existing.active === false || existing.isArchived;
    if (needsMutation && String(req.user?.role || '').toLowerCase() !== 'super_admin') {
      const access = require('../services/AccessControlService');
      const policy = await access.loadPolicy();
      const permissions = access.effectivePermissions(policy, req.user, 'function:scan-bin-create');
      if (!permissions.create) return res.status(403).json({ success: false, valid: false,
        code: 'BIN_CREATE_NOT_PERMITTED', message: 'Your account is not permitted to create or reactivate bins.' });
    }
    const result = await bins.ensureActiveDealerBin(dealerCode, binLocation, {
      createForInward: true,
      reactivateForInward: true
    });
    res.set('Cache-Control', 'private, no-store');
    return res.json({ success: true, valid: true, binLocation,
      created: Boolean(result.created), reactivated: Boolean(result.reactivated),
      message: result.created ? `Bin ${binLocation} created and ready for inward scan`
        : result.reactivated ? `Bin ${binLocation} restored and ready for inward scan`
          : `Bin ${binLocation} active – ready for scan` });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, valid: false, code: error.code, message: error.message || 'Could not resolve bin location.' });
  }
}
router.post('/resolve-bin', auth.requireAuth, resolveScanBin);

router.get('/validate-bin', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = normalizeDealerCode(req.query.dealerCode);
    const binLocation = upper(req.query.binLocation);
    if (!dealerCode || !binLocation) return res.status(400).json({ success: false, valid: false,
      binLocation, message: 'Enter a dealer and bin location.' });
    const scanType = upper(req.query.scanType || req.query.type || 'INWARD');
    // Read-only for compatibility. All scanner create/reactivate flows use
    // POST /resolve-bin after explicit operator confirmation.
    const Bin = require('../models/Bin');
    const existing = await Bin.findOne({ dealerCode, binCode: binLocation }).lean();
    if (!existing) return res.status(422).json({ success: false, valid: false,
      message: `Bin ${binLocation} does not exist for dealer ${dealerCode}. Tap Create Bin if permitted, or add it in Bin Master / Sequence Creation.` });
    if (existing.active === false || existing.isArchived) return res.status(422).json({ success: false, valid: false,
      message: `Bin ${binLocation} is inactive for dealer ${dealerCode}. Resolve it with an authorized INWARD scan or reactivate it in Bin Master.` });
    res.set('Cache-Control', 'private, no-store');
    return res.json({ success: true, valid: true, binLocation,
      created: false, reactivated: false,
      message: reactivated ? `Bin ${binLocation} restored and ready for inward scan` : `Authorized bin ${binLocation} ready` });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, valid: false, message: error.message });
  }
});

router.get('/history', auth.requireAuth, async (req, res) => {
  try {
    const historyQuery = { ...req.query };
    if (historyQuery.dealerCode && !historyQuery.auditId) {
      const audit = await getActiveAudit({ dealerCode: historyQuery.dealerCode });
      historyQuery.auditId = audit ? clean(audit.auditId || audit._id) : '__NO_ACTIVE_AUDIT__';
    }
    const filter = applyScanVisibility(req, applyTestScanMode(buildListQuery(historyQuery), req.query.testScanMode || 'real'));
    const page = Math.max(1, Number.parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(500, Math.max(10, Number.parseInt(req.query.limit || '100', 10) || 100));
    const skip = (page - 1) * limit;
    let partSearchValue = '';
    let exactPartSearch = false;
    let partSearchClauseIndex = -1;
    if (req.query.part || req.query.partNo || req.query.partNumber) {
      partSearchValue = req.query.part || req.query.partNo || req.query.partNumber;
      const partText = upper(partSearchValue);
      exactPartSearch = /^(?=.*[0-9])[A-Z0-9._/-]+$/i.test(partText)
        && normalizePartNumber(partText).length >= 6 && req.query.partMatch !== 'partial';
      filter.$and = filter.$and || [];
      partSearchClauseIndex = filter.$and.length;
      filter.$and.push(scanHistoryPartClause(partSearchValue, { exactPart: req.query.partMatch !== 'partial' }));
    }
    if (req.query.bin) {
      const binRegex = { $regex: escapeRegex(String(req.query.bin).trim()), $options: 'i' };
      filter.$and = (filter.$and || []).concat([{ $or: [{ bin: binRegex }, { binLocation: binRegex }] }]);
    }
    if (req.query.dealer) {
      const dealer = String(req.query.dealer).trim();
      filter.$or = [
        { dealerCode: { $regex: dealer, $options: 'i' } },
        { dealerName: { $regex: dealer, $options: 'i' } }
      ];
    }
    // Select-all for deletion must use the identical history criteria, but
    // only return the immutable row IDs. Do not recalculate stock summaries,
    // master prices, pagination or duplicate counts for every 500 rows.
    if (req.query.idsOnly === '1') {
      if (!auth.isAdminRole(req.user?.role)) return res.status(403).json({ success: false, message: 'Admin permission required.' });
      if (!historyQuery.dealerCode || historyQuery.dealerCode === 'ALL') {
        return res.status(400).json({ success: false, message: 'Select one dealer before deleting history.' });
      }
      const max = 15000;
      const readIds = () => Inventory.find(filter).select('_id').limit(max + 1).lean();
      let selected = await readIds();
      if (exactPartSearch && !selected.length) {
        filter.$and[partSearchClauseIndex] = scanHistoryPartClause(partSearchValue, { exactPart: false });
        selected = await readIds();
      }
      if (selected.length > max) return res.status(413).json({ success: false, message: 'More than 15,000 records match. Narrow the history by part, bin, or date and try again.' });
      return res.json({ success: true, ids: selected.map(row => String(row._id)), totalRows: selected.length });
    }
    const duplicateFilter = {};
    if (filter.dealerCode) duplicateFilter.dealerCode = filter.dealerCode;
    if (filter.auditId) duplicateFilter.auditId = filter.auditId;
    if (filter.timestamp) duplicateFilter.timestamp = filter.timestamp;
    if (req.query.type) duplicateFilter.scanType = upper(req.query.type);
    if (req.query.part || req.query.partNo || req.query.partNumber) duplicateFilter.partNumber = { $regex: escapeRegex(upper(req.query.part || req.query.partNo || req.query.partNumber)), $options: 'i' };
    if (req.query.bin) duplicateFilter.$or = [{ binLocation: { $regex: escapeRegex(String(req.query.bin).trim()), $options: 'i' } }, { duplicateBin: { $regex: escapeRegex(String(req.query.bin).trim()), $options: 'i' } }];
    const loadHistoryResults = () => Promise.all([
      Inventory.find(filter).sort({ timestamp: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
      Inventory.countDocuments(filter),
      DuplicateScanLog.countDocuments(duplicateFilter),
      Inventory.aggregate([
        { $match: filter },
        {
          $group: {
            _id: null,
            uniqueParts: {
              $addToSet: {
                $ifNull: ['$normalizedPartNumber', { $ifNull: ['$partNumber', '$part'] }]
              }
            },
            totalQuantity: {
              $sum: {
                $cond: [
                  { $ne: ['$qty', null] },
                  '$qty',
                  {
                    $cond: [
                      { $ne: ['$quantity', null] },
                      '$quantity',
                      1
                    ]
                  }
                ]
              }
            }
          }
        }
      ])
    ]);
    let [records, totalRecords, duplicateCount, totals] = await loadHistoryResults();
    if (exactPartSearch && totalRecords === 0) {
      filter.$and[partSearchClauseIndex] = scanHistoryPartClause(partSearchValue, { exactPart: false });
      [records, totalRecords, duplicateCount, totals] = await loadHistoryResults();
    }
    if (req.query.repair === '1' || req.query.repair === 'true') await repairParsedFields(records);
    const masterLookup = await masterLookupForScans(records);
    const publicRecords = records.map((record) => publicScanWithMaster(record, masterLookup));
    const aggregateTotals = totals[0] || {};
    const uniqueParts = (aggregateTotals.uniqueParts || []).map((part) => normalizePartNumber(part || '')).filter(Boolean);
    const normalizedRecords = applyMovementCountRules(uniqueReportScans(publicRecords));
    const visibleTotals = reportTotals(normalizedRecords, {
      visibleRows: normalizedRecords.length,
      duplicateCount
    });
    const inventorySummary = await scanInventorySummary(historyQuery, req);
    const partsScanned = Number(inventorySummary.netAvailableQuantity || 0);
    res.json({
      success: true,
      records: publicRecords,
      pagination: {
        page,
        limit,
        skip,
        totalRows: totalRecords,
        totalPages: Math.max(1, Math.ceil(totalRecords / limit))
      },
      summary: {
        scanRows: inventorySummary.scanRows,
        totalRows: totalRecords,
        totalRecords,
        visibleRows: publicRecords.length,
        uniqueParts: inventorySummary.uniqueParts,
        visibleUniqueParts: visibleTotals.uniqueParts,
        partsScanned,
        visiblePartsScanned: visibleTotals.partsScanned,
        totalQuantity: partsScanned,
        netAvailableQuantity: inventorySummary.netAvailableQuantity,
        databaseQuantity: Number(aggregateTotals.totalQuantity || 0),
        duplicateCount,
        unknownPartsCount: visibleTotals.unknownPartsCount,
        inwardCount: visibleTotals.inwardCount,
        outwardCount: visibleTotals.outwardCount,
        netAvailableCount: visibleTotals.netAvailableCount
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/dashboard/product-group-summary/export', auth.requireAuth, async (req, res) => {
  try {
    const { filter } = await activeDashboardScope(req.query);
    if (filter.dealerCode && filter.dealerCode !== '__NO_DEALER_SELECTED__') await require('./report').validateValuationReports(filter);
    const rows = await dashboardProductGroupSummary({ limit: 0, q: req.query.q || '', filter });
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Product Group Summary');
    sheet.columns = [
      { header: 'Product Group', key: 'productGroup', width: 24 },
      { header: 'Product Sub Group', key: 'partSubGroup', width: 26 },
      { header: 'Total Scans', key: 'totalScans', width: 14 },
      { header: 'Total Quantity', key: 'totalQuantity', width: 16 },
      { header: 'Unique Parts', key: 'uniqueParts', width: 14 },
      { header: 'Actual Stock Value (DLC)', key: 'totalDlcValue', width: 24 },
      { header: 'MRP Value (Reference)', key: 'totalMrpValue', width: 22 }
    ];
    rows.forEach((row) => sheet.addRow(row));
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153A5B' } };
    ['C', 'D', 'E'].forEach((column) => { sheet.getColumn(column).numFmt = '#,##0'; });
    ['F', 'G'].forEach((column) => { sheet.getColumn(column).numFmt = '#,##0.00'; });
    const buffer = await workbook.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="Daksh_Product_Group_Summary.xlsx"');
    return res.send(Buffer.from(buffer));
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message, reconciliation: error.reconciliation });
  }
});

function dashboardCacheViewer(req = {}) {
  const user = req.user || {};
  const permissionScope = {
    userId: clean(user.id || user._id || user.username || ''),
    role: auth.normalizeRole(user.role, ''),
    dealerAccess: Array.isArray(user.dealerAccess) ? user.dealerAccess.map(upper).sort() : [],
    permissions: user.permissions || user.effectiveAccess || {}
  };
  return createHash('sha256').update(JSON.stringify(permissionScope)).digest('hex');
}

function dashboardCacheUserTag(req = {}) {
  const user = req.user || {};
  return `dashboard-user:${clean(user.id || user._id || user.username || 'unknown')}`;
}

function dashboardCacheQuery(req = {}, view = 'dashboard', resolved = {}) {
  const filter = resolved.filter || {};
  return {
    ...req.query,
    view,
    dealerCode: filter.dealerCode || req.query?.dealerCode || '',
    auditId: filter.auditId || req.query?.auditId || '',
    range: resolved.range || req.query?.range || 'audit',
    _viewer: dashboardCacheViewer(req)
  };
}

router.post('/cache/clear', auth.requireAuth, async (req, res) => {
  try {
    const { filter } = await activeDashboardScope({ ...req.query, ...req.body });
    const scope = {
      dealerCode: filter.dealerCode === '__NO_DEALER_SELECTED__' ? '' : filter.dealerCode
    };
    clearCache({
      namespaces: [
        'dashboard', 'audit-dashboard', 'report-data', 'partwise-inventory-audit',
        'category-wise-variance-summary', 'stock-summary', 'parts-inventory-refresh',
        'report-download', 'reconciliation-report', 'movement-analysis-report',
        'reconciliation-download', 'movement-analysis-download'
      ],
      scope,
      clearInFlight: true
    });
    return res.json({ success: true, cleared: ['dashboard', 'reports'], scope });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
});

router.get('/dashboard/product-group-summary', auth.requireAuth, async (req, res) => {
  try {
    const resolved = await activeDashboardScope(req.query);
    return await sendCachedJson(res, 'dashboard', dashboardCacheQuery(req, 'product-group-summary', resolved), async (normalizedQuery) => {
      const { filter } = resolved;
      const rows = await dashboardProductGroupSummary({ limit: 100, q: normalizedQuery.q || '', filter });
      const reconciliation = filter.dealerCode && filter.dealerCode !== '__NO_DEALER_SELECTED__' ? await require('./report').validateValuationReports(filter) : null;
      return { success: true, rows, reconciliation };
    }, { tags: [dashboardCacheUserTag(req)] });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message, reconciliation: error.reconciliation });
  }
});

router.get('/dashboard/product-group-summary/details', auth.requireAuth, async (req, res) => {
  try {
    const { filter } = await activeDashboardScope(req.query);
    const data = await dashboardProductGroupDetails({
      productGroup: req.query.productGroup,
      partSubGroup: req.query.partSubGroup || req.query.productSubGroup,
      filter
    });
    const reconciliation = filter.dealerCode && filter.dealerCode !== '__NO_DEALER_SELECTED__' ? await require('./report').validateValuationReports(filter) : null;
    if (String(req.query.format || '').toLowerCase() === 'excel') {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Group Parts');
      sheet.columns = [
        { header: 'Product Group', key: 'productGroup', width: 24 },
        { header: 'Product Sub Group', key: 'partSubGroup', width: 26 },
        { header: 'Part Number', key: 'partNumber', width: 18 },
        { header: 'Part Description', key: 'partDescription', width: 36 },
        { header: 'Qty', key: 'qty', width: 12 },
        { header: 'Bin Location', key: 'binLocation', width: 16 },
        { header: 'DLC', key: 'dlc', width: 12 },
        { header: 'Actual Stock Value (DLC)', key: 'dlcTotal', width: 24 },
        { header: 'MRP (Reference)', key: 'mrp', width: 16 },
        { header: 'MRP Value (Reference)', key: 'mrpTotal', width: 22 }
      ];
      data.rows.forEach((row) => sheet.addRow({ productGroup: data.productGroup, partSubGroup: data.partSubGroup, ...row }));
      sheet.addRow({});
      sheet.addRow({ partDescription: 'Total Parts', qty: data.totals.partCount });
      sheet.addRow({ partDescription: 'Total Qty', qty: data.totals.totalQty });
      sheet.addRow({ partDescription: 'Total DLC Stock Value', dlcTotal: data.totals.totalDlcValue });
      sheet.addRow({ partDescription: 'Total MRP Value (Reference)', mrpTotal: data.totals.totalMrpValue });
      sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153A5B' } };
      ['E'].forEach((column) => { sheet.getColumn(column).numFmt = '#,##0'; });
      ['G', 'H', 'I', 'J'].forEach((column) => { sheet.getColumn(column).numFmt = '#,##0.00'; });
      const buffer = await workbook.xlsx.writeBuffer();
      const safeGroup = data.productGroup.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '') || 'Product_Group';
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="Daksh_${safeGroup}_Parts.xlsx"`);
      return res.send(Buffer.from(buffer));
    }
    return res.json({ success: true, ...data, reconciliation });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message, reconciliation: error.reconciliation });
  }
});

router.get('/dashboard', auth.requireAuth, async (req, res) => {
  try {
    const resolved = await activeDashboardScope(req.query);
    return await sendCachedJson(res, 'dashboard', dashboardCacheQuery(req, 'dashboard', resolved), async () => {
      const { filter, range, activeAudit } = resolved;
      const [stats, recent] = await Promise.all([
      dashboardStats(filter),
      dashboardRecentRows(filter, 20)
    ]);
    stampDashboardScope(stats, filter);
    stats.dashboardRange = range || 'audit';

    return {
      success: true,
      activeAudit,
      range: range || 'audit',
      dealerCode: filter.dealerCode || '',
      auditId: filter.auditId || '',
      stats,
      reconciliation: null,
      recent
    };
    }, { tags: [dashboardCacheUserTag(req)] });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message, reconciliation: error.reconciliation });
  }
});

router.get('/recent', auth.requireAuth, async (req, res) => {
  try {
    const resolved = await activeDashboardScope(req.query);
    return await sendCachedJson(res, 'dashboard', dashboardCacheQuery(req, 'recent', resolved), async (normalizedQuery) => {
      const limit = Math.min(Number(normalizedQuery.limit || 10), 100);
      const { filter } = resolved;
      const scans = await dashboardRecentRows(filter, limit);
      return { success: true, records: scans, scans };
    }, { tags: [dashboardCacheUserTag(req)] });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/live', auth.requireAuth, async (req, res) => {
  try {
    const resolved = await activeDashboardScope(req.query);
    return await sendCachedJson(res, 'dashboard', dashboardCacheQuery(req, 'live', resolved), async (normalizedQuery) => {
      const limit = Math.min(Number(normalizedQuery.limit || 50), 200);
      const { filter } = resolved;
      const records = await Inventory.find(applyTestScanMode({ ...filter }, normalizedQuery.testScanMode || 'real'))
        .sort({ timestamp: -1, createdAt: -1 })
        .limit(limit)
        .lean();
      const masterLookup = await masterLookupForScans(records);
      return { success: true, records: records.map((record) => publicScanWithMaster(record, masterLookup)) };
    }, { tags: [dashboardCacheUserTag(req)] });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/repair-sync-status', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const safeSourceFilter = {
      $or: [
        { deviceId: /^WEB-/i },
        { source: { $in: ['barcode', 'manual', 'scanner', 'api', 'mobile', 'qr'] } }
      ]
    };
    const repairableSyncFilter = {
      ...safeSourceFilter,
      syncStatus: { $ne: 'synced' },
      scanStatus: { $in: acceptedStatuses() },
      $and: [masterValidation.validScanClause()]
    };
    const invalidLiveFilter = {
      $or: [
        masterValidation.notInMasterClause(),
        { syncStatus: { $in: ['failed', 'rejected', 'duplicate'] } },
        { scanStatus: { $in: ['FAILED', 'REJECTED', 'DUPLICATE', 'DUPLICATE_BLOCKED'] } }
      ]
    };

    const invalidRows = await Inventory.find(invalidLiveFilter).lean();
    const rejectedMoved = [];
    const deletedAuditRows = [];
    for (const scan of invalidRows) {
      const warningText = [scan.warnings, scan.remarks]
        .flat()
        .filter(Boolean)
        .join(' ');
      const notInMaster = scan.masterFound === false
        || scan.masterMatch === false
        || scan.isMasterMatched === false
        || /not\s+found\s+in\s+master|invalid\s+part/i.test(warningText);
      if (notInMaster) {
        await masterValidation.saveRejectedScan({
          ...scan,
          rawScannedValue: scan.rawScan || scan.rawScanString || scan.rawUpi || '',
          extractedPartNumber: scan.normalizedPartNumber || scan.partNumber || scan.part || '',
          originalScanId: scan.scanId || scan.uniqueScanId || String(scan._id),
          originalInventoryId: scan._id,
          sourceRoute: 'repair-sync-status:not-in-master',
          defaultScanMode: scan.scanMode || scan.source || 'Sync',
          reason: scan.syncError || scan.remarks || INVALID_PART_MESSAGE
        });
        rejectedMoved.push(scan);
      } else {
        deletedAuditRows.push(scan);
      }
    }
    if (deletedAuditRows.length) {
      await DeletedScanLog.insertMany(deletedAuditRows.map((scan) => ({
        deletedBy: req.user.username || req.user.name || 'admin',
        dealerCode: scan.dealerCode || '',
        partNumber: scan.partNumber || scan.part || '',
        qty: Number(scan.qty || scan.quantity || 0),
        scanType: scan.scanType || scan.type || '',
        reason: scan.syncError || scan.remarks || 'Repair cleanup for failed/duplicate inventory row',
        source: 'Repair',
        scanId: scan.scanId || scan.uniqueScanId || String(scan._id)
      })));
    }
    if (invalidRows.length) {
      await scanModification.softDeleteScans(
        { _id: { $in: invalidRows.map((row) => row._id) } },
        req,
        { reason: req.body?.reason || 'Repair cleanup', remarks: req.body?.remarks || 'Removed failed or duplicate rows during repair.' }
      );
      await refreshInventoryUpiScopes(invalidRows);
    }

    const result = await Inventory.updateMany(repairableSyncFilter, {
      $set: { syncStatus: 'synced', synced: true, isSynced: true, syncError: '' }
    });
    const count = result.modifiedCount || result.nModified || 0;
    invalidateInventoryCaches({}, ['scan', 'report', 'dashboard']);
    if (req.io) {
      req.io.emit('scan:deleted');
      req.io.emit('scan:saved');
      req.io.emit('stats:update');
    }
    res.json({
      success: true,
      message: `Repair complete. ${count} valid server rows marked synced, ${rejectedMoved.length} invalid rows moved to rejected, ${deletedAuditRows.length} failed/duplicate rows removed from live inventory.`,
      matchedCount: result.matchedCount || result.n || 0,
      modifiedCount: count,
      rejectedMovedCount: rejectedMoved.length,
      removedInvalidCount: invalidRows.length,
      removedFailedCount: deletedAuditRows.length
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/deduplicate', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const duplicates = await Inventory.aggregate([
      { $match: { uniqueScanId: { $ne: '' } } },
      { $group: { _id: '$uniqueScanId', ids: { $push: '$_id' }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } }
    ]);
    const deleteIds = duplicates.flatMap((item) => item.ids.slice(1));
    const deleteRows = deleteIds.length ? await Inventory.find({ _id: { $in: deleteIds } }).lean() : [];
    const result = deleteIds.length
      ? await scanModification.softDeleteScans(
        { _id: { $in: deleteIds } },
        req,
        { reason: req.body?.reason || 'Duplicate cleanup', remarks: req.body?.remarks || 'Duplicate scan rows retained in history.' }
      )
      : { deletedCount: 0 };
    await refreshInventoryUpiScopes(deleteRows);
    invalidateInventoryCaches({}, ['scan', 'report', 'dashboard']);
    req.io.emit('scan:deleted');
    req.io.emit('stats:update');
    res.json({ success: true, duplicateGroups: duplicates.length, deletedCount: result.deletedCount });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/move-not-in-master-to-rejected', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const records = await Inventory.find({}).lean();
    let movedCount = 0;
    const movedIds = [];
    for (const scan of records) {
      const partNumber = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part || '');
      const master = await findMasterPart(partNumber, scan.dealerCode);
      if (master) continue;
      const rejected = await masterValidation.saveRejectedScan({
        ...scan,
        rawScannedValue: scan.rawScan || scan.rawScanString || scan.rawUpi || '',
        extractedPartNumber: partNumber,
        originalScanId: scan.scanId || scan.uniqueScanId || String(scan._id),
        originalInventoryId: scan._id,
        sourceRoute: 'cleanup:move-not-in-master-to-rejected',
        defaultScanMode: scan.synced || scan.isSynced ? 'Sync' : 'Manual'
      });
      if (rejected) {
        movedCount += 1;
        movedIds.push(scan._id);
      }
    }
    const deleteRows = movedIds.length ? await Inventory.find({ _id: { $in: movedIds } }).lean() : [];
    const deleteResult = movedIds.length
      ? await scanModification.softDeleteScans(
        { _id: { $in: movedIds } },
        req,
        { reason: req.body?.reason || 'Moved to rejected', remarks: req.body?.remarks || 'Part was not found in the active master catalogue.' }
      )
      : { deletedCount: 0 };
    await refreshInventoryUpiScopes(deleteRows);
    invalidateInventoryCaches({}, ['scan', 'report', 'dashboard']);
    req.io.emit('scan:deleted');
    req.io.emit('scan:saved');
    req.io.emit('stats:update');
    res.json({
      success: true,
      message: `Moved ${movedCount} not-in-master scans to rejected report`,
      scannedCount: records.length,
      movedCount,
      deletedCount: deleteResult.deletedCount || 0
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/list', auth.requireAuth, async (req, res) => {
  try {
    const filter = applyTestScanMode(buildListQuery(req.query), req.query.testScanMode || 'real');
    const limit = Math.min(Number(req.query.limit || 200), 1000);
    const records = await Inventory.find(filter).sort({ timestamp: -1, createdAt: -1 }).limit(limit).lean();
    const stats = await dashboardStats(filter);
    const masterLookup = await masterLookupForScans(records);
    res.json({ success: true, records: records.map((record) => publicScanWithMaster(record, masterLookup)), stats });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/delete-selected', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    if (String(req.body.confirmText || '') !== 'DELETE') {
      return res.status(400).json({ success: false, message: 'Type DELETE to confirm' });
    }
    const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
    if (!ids.length) {
      return res.status(400).json({ success: false, message: 'Select records to delete' });
    }
    const rows = await Inventory.find({ _id: { $in: ids } }).lean();
    const result = await scanModification.softDeleteScans({ _id: { $in: ids } }, req, {
      reason: req.body.reason,
      remarks: req.body.remarks
    });
    await refreshInventoryUpiScopes(rows);
    invalidateInventoryCaches({}, ['scan', 'report', 'dashboard']);
    req.io.emit('scan:deleted');
    req.io.emit('stats:update');
    res.json({ success: true, deletedCount: result.deletedCount });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/delete-all', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    if (String(req.body.confirmText || '') !== 'DELETE') {
      return res.status(400).json({ success: false, message: 'Type DELETE to confirm' });
    }

    const scope = String(req.body.scope || '').trim();
    const filter = {};
    if (scope === 'dealer') {
      const dealerCode = upper(req.body.dealerCode);
      if (!dealerCode) {
        return res.status(400).json({ success: false, message: 'Dealer code is required' });
      }
      filter.dealerCode = dealerCode;
      if (req.body.auditId) filter.auditId = String(req.body.auditId).trim();
    } else if (scope === 'date') {
      const dateBefore = new Date(req.body.dateBefore);
      if (Number.isNaN(dateBefore.getTime())) {
        return res.status(400).json({ success: false, message: 'Valid date is required' });
      }
      filter.timestamp = { $lt: dateBefore };
    } else if (scope === 'category') {
      const category = String(req.body.category || '').trim();
      if (!category) {
        return res.status(400).json({ success: false, message: 'Category is required' });
      }
      filter.category = category;
    } else if (scope === 'bin') {
      const bin = String(req.body.bin || '').trim();
      if (!bin) {
        return res.status(400).json({ success: false, message: 'Bin location is required' });
      }
      filter.bin = bin;
    } else if (scope !== 'system') {
      return res.status(400).json({ success: false, message: 'Invalid delete scope' });
    }

    const rows = await Inventory.find(filter).lean();
    const result = await scanModification.softDeleteScans(filter, req, {
      reason: req.body.reason,
      remarks: req.body.remarks
    });
    let duplicateLogsDeleted = 0;
    if (scope === 'dealer' || scope === 'date') {
      duplicateLogsDeleted = (await DuplicateScanLog.deleteMany(filter)).deletedCount || 0;
    }
    await refreshInventoryUpiScopes(rows);
    invalidateInventoryCaches({}, ['scan', 'report', 'dashboard']);
    req.io.emit('scan:deleted');
    req.io.emit('stats:update');
    res.json({ success: true, deletedCount: result.deletedCount, duplicateLogsDeleted });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
module.exports.parseRawScan = parseRawScan;
module.exports.resolveScanQuantity = resolveScanQuantity;
module.exports.buildListQuery = buildListQuery;
module.exports.testScanClause = testScanClause;
module.exports.applyTestScanMode = applyTestScanMode;
module.exports.applyRecentScanMode = applyRecentScanMode;
module.exports.applyTransactionScanFilter = applyTransactionScanFilter;
module.exports.nonVerificationScanClause = nonVerificationScanClause;
module.exports.cleanupTestScans = cleanupTestScans;
module.exports.buildSyncKey = buildSyncKey;
module.exports.extractUpiId = extractUpiId;
module.exports.upper = upper;
module.exports.normalizeDealerCode = normalizeDealerCode;
module.exports.findMasterPart = findMasterPart;
module.exports.numberValue = numberValue;
module.exports.dashboardStats = dashboardStats;
module.exports.dashboardValuationRows = dashboardValuationRows;
module.exports.dashboardAggregateSummary = dashboardAggregateSummary;
module.exports.dashboardRecentRows = dashboardRecentRows;
module.exports.publicScan = publicScan;
module.exports.manualDuplicatePayload = manualDuplicatePayload;
module.exports.addManualQuantity = addManualQuantity;
module.exports.fittedIdentityFilter = fittedIdentityFilter;
module.exports.fittedAnyIdentityFilter = fittedAnyIdentityFilter;
module.exports.findBackendDuplicate = findBackendDuplicate;
module.exports.duplicateLookupPayload = duplicateLookupPayload;
module.exports.prepareFittedScan = prepareFittedScan;
module.exports.availableInwardStock = availableInwardStock;
module.exports.buildScanHistoryOutwardMovement = buildScanHistoryOutwardMovement;
module.exports.verifyPartOnly = verifyPartOnly;
module.exports.resolveScanBin = resolveScanBin;

module.exports.scanInventorySummary = scanInventorySummary;
