const express = require('express');
const { randomUUID } = require('crypto');
const Inventory = require('../models/Inventory');
const DealerStock = require('../models/DealerStock');
const Bin = require('../models/Bin');
const MasterPart = require('../models/MasterPart');
const Dealer = require('../models/Dealer');
const Device = require('../models/Device');
const SyncLog = require('../models/SyncLog');
const DuplicateScanLog = require('../models/DuplicateScanLog');
const VerificationLog = require('../models/VerificationLog');
const User = require('../models/User');
const auth = require('./auth');
const inventory = require('./inventory');
const { isLocalhostUrl, serverInfo } = require('../utils/network');
const { getActiveAudit, publicAudit } = require('../utils/audit');
const { normalizePartNumber: normalizePartNo } = require('../utils/normalize');
const MasterCatalogue = require('../models/MasterCatalogue');
const ScanAuditLog = require('../models/ScanAuditLog');
const { cataloguePayload } = require('../utils/catalogue');
const { makeQrFingerprint, isDuplicateKeyError } = require('../utils/scanIdentity');
const masterValidation = require('../utils/masterValidation');
const { dateDebugPayload, formatIstDateTime, validDate: validTimestamp } = require('../utils/time');
const { decorateScanValue, money } = require('../utils/inventoryValueEngine');
const { resolveCategoryFromMaster } = require('../utils/categoryResolver');
const duplicatePolicy = require('../utils/scanDuplicatePolicy');
const fittedStock = require('../utils/fittedStock');
const smartBinSettingsRoute = require('./settings');
const {
  getSmartBinSuggestion,
  recordPartBinLocationFromScan,
  recordPartBinLocationsForScans
} = require('../services/PartBinLocationService');
const { ensureActiveDealerBin } = require('../services/DealerBinService');
const {
  activeInventoryValue,
  movementTypeValue,
  recomputeUpiInventoryState,
  remainingQtyValue,
  upiCodeValue
} = require('../utils/inventoryMovementState');
const { Prisma, getPrismaClient, isDatabaseReady, withDatabaseTransaction } = require('../services/prisma');
const { invalidateCache } = require('../utils/safeCache');
const { runScanTask } = require('../utils/scanConcurrency');
const scanModification = require('../services/ScanModificationService');
const { defaultQuantityFromMoq } = require('../utils/partMoq');

const pendingUpiStateRefreshes = new Map();
let activeUpiStateRefreshes = 0;
const MAX_PARALLEL_UPI_REFRESHES = 2;

function scheduleUpiStateRefreshAfterResponse(scan, req) {
  const upiCode = upiCodeValue(scan);
  if (!upiCode) return;
  const key = [upper(scan.dealerCode), clean(scan.auditId), upiCode].join('|');
  const response = req && req.res;
  const startQueued = () => {
    for (const [pendingKey, entry] of pendingUpiStateRefreshes) {
      if (activeUpiStateRefreshes >= MAX_PARALLEL_UPI_REFRESHES) break;
      if (entry.running || !entry.dirty) continue;
      entry.running = true;
      activeUpiStateRefreshes += 1;
      void (async () => {
        try {
          while (entry.dirty) {
            entry.dirty = false;
            const refreshStartedAt = performance.now();
            await recomputeUpiInventoryState(Inventory, entry.scan);
            if (process.env.SCAN_PERF_LOGS === 'true') {
              console.info('[SCAN_PERF_BACKGROUND]', JSON.stringify({
                stage: 'upiInventoryState',
                durationMs: Math.round(performance.now() - refreshStartedAt)
              }));
            }
          }
        } catch (error) {
          console.warn('[SCAN PERF] UPI inventory state refresh failed:', error.message);
        } finally {
          entry.running = false;
          activeUpiStateRefreshes -= 1;
          if (!entry.dirty) pendingUpiStateRefreshes.delete(pendingKey);
          startQueued();
        }
      })();
    }
  };
  const schedule = () => setImmediate(() => {
    let entry = pendingUpiStateRefreshes.get(key);
    if (!entry) {
      entry = { scan, dirty: true, running: false };
      pendingUpiStateRefreshes.set(key, entry);
    } else {
      entry.scan = scan;
      entry.dirty = true;
    }
    startQueued();
  });
  if (response && !response.writableEnded) response.once('finish', schedule);
  else schedule();
}
const {
  MISSING_PART_MASTER_PRICE_MESSAGE,
  getPriceFromPartMaster,
  masterPriceMissing,
  masterPriceScanFields,
  priceFromPartMasterRecord,
  savedAuditPrice
} = require('../utils/partMasterPrice');

const router = express.Router();
const VALID_TYPES = ['AUDIT', 'INWARD', 'OUTWARD', 'VERIFICATION', 'FITTED', 'DAMAGE'];
const BIN_REQUIRED_MESSAGE = 'Please enter/select the source bin location first.';
const UPI_LOCATION_REQUIRED_MESSAGE = 'Unable to identify current location of this UPI. Please verify transaction history.';
const OUTWARD_SCANNED_STOCK_REQUIRED_MESSAGE = 'Part/UPI is not available in current inventory. OUTWARD cannot be processed.';
const UPI_ALREADY_OUTWARD_MESSAGE = 'This UPI is already OUTWARD or is no longer available in inventory.';
const UPI_ALREADY_FITTED_MESSAGE = 'This UPI is already marked as fitted.';
const INVALID_PART_MESSAGE = masterValidation.INVALID_PART_MESSAGE || 'Invalid part number - not found in master catalogue';
const SYNC_VERBOSE_LOGS = process.env.SYNC_VERBOSE_LOGS === 'true';

/**
 * ====================================================================
 * SYNC ROUTE - INVENTORY VALUE CALCULATION COMPLIANCE
 * ====================================================================
 *
 * CRITICAL BUSINESS RULE:
 *   finalInventoryValue = qty × valuationMRP
 *
 * WHERE valuationMRP MUST BE:
 *   1. Manual MRP (if user entered manually)
 *   2. Scanned UPI MRP (if from QR/barcode)
 *   3. Parsed MRP from raw scan payload
 *   4. Current catalogue/master MRP fallback when QR has no price
 *   5. Stored valuationMRP only with correct source flag
 *
 * ENFORCEMENT:
 *   - decorateScanValue() from inventoryValueEngine.js sets valuationMRP
 *   - valuationFields() calls decorateScanValue()
 *   - finalInventoryValue calculated using valuationFields.valuationMRP
 *   - Manual batch merges use existing valuationMRP (not master)
 *
 * VALIDATION:
 *   - All valuationMRP values must have corresponding valuationSource
 *   - valuationSource must come from Part Master pricing
 *   - If valuationMRP = 0, Part Master pricing is missing and sync should fail
 *
 * ====================================================================
 */
const NO_OUTWARD_STOCK_MESSAGE = 'Part is not available in the selected source bin.';

function clean(value) {
  return String(value || '').trim();
}

async function mapWithConcurrency(items, concurrency, worker) {
  const values = Array.isArray(items) ? items : [];
  const limit = Math.max(1, Math.min(values.length || 1, Number(concurrency) || 1));
  const results = new Array(values.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (nextIndex < values.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(values[index], index);
    }
  }));
  return results;
}

function upper(value) {
  return clean(value).toUpperCase();
}

async function getMasterPrice(partNumber, dealerCode = '', master = null, auditId = '', validatedPrice = undefined) {
  const currentPrice = validatedPrice === undefined
    ? getPriceFromPartMaster(partNumber, dealerCode)
    : Promise.resolve(validatedPrice);
  if (!auditId) return currentPrice;
  const part = normalizePartNo(partNumber);
  const filter = {
    dealerCode: upper(dealerCode), auditId: clean(auditId),
    $or: [{ normalizedPartNumber: part }, { partNumber: part }, { part }]
  };
  const [current, savedScan, savedStock] = await Promise.all([
    currentPrice,
    Inventory.findOne(filter).sort({ timestamp: 1, createdAt: 1 }).lean(),
    DealerStock.findOne(filter).sort({ createdAt: 1 }).lean()
  ]);
  return savedAuditPrice(savedScan || savedStock, current || master) || current;
}

function validDate(value) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

function newestDate(...values) {
  return values
    .map(validDate)
    .filter(Boolean)
    .sort((a, b) => b.getTime() - a.getTime())[0] || null;
}

async function latestSuccessfulSyncTime(dealerCode = '') {
  const dealer = upper(dealerCode);
  const syncFilter = dealer ? { dealerCode: dealer } : {};
  const inventoryFilter = { ...syncFilter, $and: [nonVerificationScanClause()] };
  const [lastLog, lastDevice, lastInventory] = await Promise.all([
    SyncLog.findOne({ ...syncFilter, status: { $in: ['success', 'partial'] } }).sort({ updatedAt: -1, createdAt: -1 }).select('updatedAt createdAt').lean(),
    Device.findOne({ ...syncFilter, lastSyncTime: { $exists: true, $ne: null } }).sort({ lastSyncTime: -1 }).select('lastSyncTime').lean(),
    Inventory.findOne({ ...inventoryFilter, $or: [{ syncStatus: 'synced' }, { isSynced: true }, { synced: true }] }).sort({ updatedAt: -1, timestamp: -1 }).select('updatedAt timestamp').lean()
  ]);
  return newestDate(
    lastLog && (lastLog.updatedAt || lastLog.createdAt),
    lastDevice && lastDevice.lastSyncTime,
    lastInventory && (lastInventory.updatedAt || lastInventory.timestamp)
  );
}

function compactUserContext(source = {}) {
  const loginId = clean(source.loginId || source.username || source.email || source.user || source.userID);
  const userId = clean(source.userId || source.id || source._id || loginId);
  const userName = clean(source.userName || source.staffName || source.name || source.username || loginId);
  return {
    userId,
    loginId,
    userName,
    staffName: clean(source.staffName || source.name || userName),
    role: clean(source.role).toLowerCase()
  };
}

function applyUserContext(target = {}, context = {}) {
  const cleanContext = compactUserContext(context);
  if (!target.userId && cleanContext.userId) target.userId = cleanContext.userId;
  if (!target.loginId && cleanContext.loginId) target.loginId = cleanContext.loginId;
  if (!target.staffName && cleanContext.staffName) target.staffName = cleanContext.staffName;
  if (!target.userName && cleanContext.userName) target.userName = cleanContext.userName;
  if (!target.role && cleanContext.role) target.role = cleanContext.role;
  return target;
}

async function userByContext(context = {}) {
  const keys = Array.from(new Set([
    context.userId,
    context.loginId,
    context.userName,
    context.staffName
  ].map((value) => clean(value)).filter(Boolean)));
  if (!keys.length) return null;
  return User.findOne({
    $or: [
      { _id: { $in: keys.filter((value) => /^[a-f\d]{24}$/i.test(value)) } },
      { username: { $in: keys } },
      { email: { $in: keys } },
      { name: { $in: keys } }
    ]
  }).lean();
}

async function resolveScanUserContext(req = {}, scan = {}) {
  const body = req.body || {};
  const context = {};
  if (req.user) {
    applyUserContext(context, req.user);
    context.userId = clean(req.user.id || req.user._id || context.userId);
    context.loginId = clean(req.user.username || req.user.email || context.loginId).toLowerCase();
    context.userName = clean(req.user.name || req.user.username || context.userName);
    context.staffName = context.userName;
    context.role = auth.normalizeRole(req.user.role);
  } else {
    // Never trust a role supplied by an offline payload. Resolve identity from
    // the authenticated request or the server-side user record only.
    const sourceWithoutRole = { ...(scan.source || {}) };
    const bodyWithoutRole = { ...body };
    const scanWithoutRole = { ...scan };
    delete sourceWithoutRole.role;
    delete bodyWithoutRole.role;
    delete scanWithoutRole.role;
    applyUserContext(context, sourceWithoutRole);
    applyUserContext(context, bodyWithoutRole);
    applyUserContext(context, scanWithoutRole);
  }

  const deviceId = clean(scan.deviceId || body.deviceId);
  // Browser saves already have a complete authenticated identity. Physical
  // keyboard scanners use the barcode form and need no device enrichment.
  const browserSource = normalizeSource(scan.scanSource || scan.source?.source || scan.source?.scanSource || scan.source, 'mobile');
  const authenticatedBrowser = req.user && ['manual', 'barcode'].includes(browserSource);
  if (deviceId && !authenticatedBrowser) {
    const device = await Device.findOne({ deviceId }).lean().catch(() => null);
    if (device) applyUserContext(context, device);
  }

  if (!context.userId || !context.userName || !context.role) {
    const user = await userByContext(context).catch(() => null);
    if (user) {
      applyUserContext(context, user);
      context.role = auth.normalizeRole(user.role);
    }
  }

  return context;
}

function normalizeScanType(value) {
  return movementTypeValue({ scanType: value || 'INWARD' });
}

function rawIdentity(scan = {}) {
  return clean(scan.rawScanString || scan.rawScan || scan.rawBarcode || scan.rawQR || scan.rawUpi || scan.upiNo || scan.upiId);
}

function acceptedStatuses() {
  return ['ACCEPTED', 'SUPERVISOR_APPROVED', 'OUTWARD_DONE'];
}

function nonVerificationScanClause() {
  return { $nor: [{ scanType: 'VERIFICATION' }, { type: 'VERIFICATION' }] };
}

function scanQtyExpression() {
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
        { case: { $in: [type, ['INWARD', 'FITTED_RETURN']] }, then: { $abs: qty } },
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
      { $in: [type, ['INWARD', 'FITTED_RETURN']] },
      { $abs: qty },
      0
    ]
  };
}

async function autoDetectOutwardBin(scan = {}) {
  const dealerCode = upper(scan.dealerCode);
  const partNumber = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part);
  const requestedBin = upper(scan.binLocation || scan.bin || '');
  if (!dealerCode || !partNumber) return null;
  const upiCode = upiCodeValue(scan);
  if (upiCode) {
    const location = scan._upiCurrentLocation || await resolveUpiCurrentLocation(scan);
    if (!location) return null;
    if (location.status === 'AVAILABLE' && location.locationType === 'BIN' && location.binLocation) {
      return { binLocation: location.binLocation, sourceLocationType: 'BIN', location };
    }
    if (scan.scanType === 'OUTWARD' && location.status === 'FITTED' && location.locationType === 'WORKSHOP') {
      return { binLocation: '', sourceLocationType: 'WORKSHOP', location };
    }
    return null;
  }
  const match = {
    dealerCode,
    scanStatus: { $in: acceptedStatuses() },
    syncStatus: 'synced',
    isDuplicate: { $ne: true },
    isDeleted: { $ne: true },
    deletedAt: null,
    $or: [
      { normalizedPartNumber: partNumber },
      { partNumber },
      { part: partNumber }
    ],
    $and: [
      {
        $or: [
          { binLocation: { $nin: [null, ''] } },
          { bin: { $nin: [null, ''] } }
        ]
      }
    ]
  };
  if (requestedBin) {
    match.$and = (match.$and || []).concat([{ $or: [{ binLocation: requestedBin }, { bin: requestedBin }] }]);
  }
  match.$and = (match.$and || []).concat([nonVerificationScanClause()]);
  if (scan.auditId) match.auditId = clean(scan.auditId);
  const rows = await Inventory.aggregate([
    { $match: match },
    {
      $addFields: {
        _outwardBin: {
          $trim: {
            input: { $toString: { $ifNull: ['$binLocation', { $ifNull: ['$bin', ''] }] } }
          }
        },
        _outwardQty: scanQtyExpression(),
        _inwardQty: inwardQtyExpression()
      }
    },
    { $match: { _outwardBin: { $nin: ['', 'NULL', 'UNDEFINED'] } } },
    {
      $group: {
        _id: '$_outwardBin',
        availableQty: { $sum: '$_outwardQty' },
        inwardQty: { $sum: '$_inwardQty' },
        oldestScanTime: { $min: '$timestamp' },
        oldestCreatedAt: { $min: '$createdAt' }
      }
    },
    { $match: { inwardQty: { $gt: 0 }, availableQty: { $gt: 0 } } }
  ]);
  if (!rows.length) return null;
  const binCodes = rows.map((row) => upper(row._id)).filter(Boolean);
  const bins = await Bin.find({ dealerCode, binCode: { $in: binCodes } }).lean().catch(() => []);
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
  return {
    binLocation: upper(rows[0]._id),
    availableQty: Number(rows[0].availableQty || 0)
  };
}

async function resolveUpiCurrentLocation(scan = {}) {
  let upiCode = upper(upiCodeValue(scan));
  const rawToken = /^[a-z0-9._-]+$/i.test(clean(scan.rawScanString || scan.rawScan)) ? upper(scan.rawScanString || scan.rawScan) : '';
  const identities = Array.from(new Set([rawToken, upiCode].filter(Boolean)));
  const dealerCode = upper(scan.dealerCode);
  if (!identities.length || !dealerCode) return null;
  const rows = await Inventory.find({
    dealerCode,
    isDeleted: { $ne: true },
    deletedAt: null,
    ...(scan.auditId ? { auditId: clean(scan.auditId) } : {}),
    $or: identities.flatMap(identity => [{ upiCode: identity }, { upiNo: identity }, { upiId: identity }])
  }).lean();
  const exactRawRows = rawToken ? rows.filter(row => [row.upiCode, row.upiNo, row.upiId].some(value => upper(value) === rawToken)) : [];
  const validRows = (exactRawRows.length ? exactRawRows : rows).filter((row) => (
    !['FAILED', 'REJECTED', 'DUPLICATE'].includes(upper(row.syncStatus || ''))
    &&
    ['ACCEPTED', 'SUPERVISOR_APPROVED', 'OUTWARD_DONE'].includes(upper(row.scanStatus || 'ACCEPTED'))
    && ['INWARD', 'FITTED_RETURN', 'FITTED', 'OUTWARD', 'DAMAGE'].includes(movementTypeValue(row))
  ));
  const eventTime = (row) => {
    const movement = movementTypeValue(row);
    const candidate = movement === 'FITTED' && row.fittedStatusUpdatedAt
      ? row.fittedStatusUpdatedAt
      : (row.timestamp || row.createdAt || row.updatedAt);
    const parsed = new Date(candidate || 0).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
  };
  validRows.sort((a, b) => eventTime(a) - eventTime(b) || String(a._id || a.id || '').localeCompare(String(b._id || b.id || '')));
  const latest = validRows[validRows.length - 1];
  if (!latest) return null;
  const requestedPart = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part);
  const historyPart = normalizePartNumber(latest.normalizedPartNumber || latest.partNumber || latest.part);
  const inferredIdentityPart = rawToken && requestedPart === normalizePartNumber(rawToken);
  if (!historyPart || (requestedPart && !inferredIdentityPart && requestedPart !== historyPart)) return null;
  upiCode = upper(latest.upiCode || latest.upiNo || latest.upiId || upiCode);

  const explicitStatus = upper(latest.upiStatus || '');
  const explicitLocation = upper(latest.currentLocationType || '');
  if (explicitStatus === 'OUTWARD' || explicitLocation === 'OUTWARD') {
    return { upiCode, partNumber: historyPart, status: 'OUTWARD', locationType: 'OUTWARD', row: latest };
  }
  if (explicitStatus === 'DAMAGE' || explicitLocation === 'DAMAGE') {
    return { upiCode, partNumber: historyPart, status: 'DAMAGE', locationType: 'DAMAGE', row: latest };
  }
  if (explicitStatus === 'FITTED' || explicitLocation === 'WORKSHOP') {
    return { upiCode, partNumber: historyPart, status: 'FITTED', locationType: 'WORKSHOP', row: latest };
  }
  if (explicitStatus === 'AVAILABLE' && explicitLocation === 'BIN') {
    const binLocation = upper(latest.currentBin || latest.binLocation || latest.bin || '');
    if (binLocation) return { upiCode, partNumber: historyPart, status: 'AVAILABLE', locationType: 'BIN', binLocation, row: latest };
  }

  const movement = movementTypeValue(latest);
  const fittedState = fittedStock.fittedStatus(latest);
  if (movement === 'OUTWARD' || (movement === 'FITTED' && fittedState === 'BILLED')) {
    return { upiCode, partNumber: historyPart, status: 'OUTWARD', locationType: 'OUTWARD', row: latest };
  }
  if (movement === 'DAMAGE') return { upiCode, partNumber: historyPart, status: 'DAMAGE', locationType: 'DAMAGE', row: latest };
  if (movement === 'FITTED' && fittedState === 'FITTED_PENDING') {
    return { upiCode, partNumber: historyPart, status: 'FITTED', locationType: 'WORKSHOP', row: latest };
  }
  if (movement === 'FITTED' && ['RETURNED_TO_BIN', 'CANCELLED'].includes(fittedState)) {
    const binLocation = upper(latest.returnedToBin || latest.currentBin || latest.binLocation || latest.bin || '');
    if (binLocation) return { upiCode, partNumber: historyPart, status: 'AVAILABLE', locationType: 'BIN', binLocation, row: latest };
  }
  if (movement === 'INWARD' || movement === 'FITTED_RETURN') {
    const binLocation = upper(latest.currentBin || latest.binLocation || latest.bin || '');
    if (binLocation && Number(latest.qty ?? latest.quantity ?? 0) > 0) {
      return { upiCode, partNumber: historyPart, status: 'AVAILABLE', locationType: 'BIN', binLocation, row: latest };
    }
  }
  return null;
}

async function prepareUpiSourceLocation(scan = {}, options = {}) {
  if (!['OUTWARD', 'FITTED', 'DAMAGE'].includes(scan.scanType)) return null;
  // Only the server's stock-checked Scan History action may sell by part/bin.
  // This option is never read from a submitted scan or request body.
  if (scan.scanType === 'OUTWARD' && options.scanHistoryOutward === true && !upiCodeValue(scan)) return null;
  // OUTWARD always requires a barcode/UPI that resolves to this dealer's valid
  // physical scan history. Part master/DMS stock is not sufficient evidence.
  if (!upiCodeValue(scan) && isManualEntry(scan)) return null;
  const requestedBin = upper(scan.binLocation || scan.bin || scan.sourceBin || '');
  const location = await resolveUpiCurrentLocation(scan);
  if (!location) return scan.scanType === 'OUTWARD' ? OUTWARD_SCANNED_STOCK_REQUIRED_MESSAGE : UPI_LOCATION_REQUIRED_MESSAGE;
  if (isManualEntry(scan) && requestedBin && location.binLocation && requestedBin !== upper(location.binLocation)) {
    return `Selected bin ${requestedBin} does not match this UPI's current bin ${upper(location.binLocation)}.`;
  }
  scan.upiNo = location.upiCode;
  scan.upiId = location.upiCode;
  // A standalone serial consumes its stored pack; an encoded pack must agree.
  const sourceQuantity = Number(location.row.qty ?? location.row.quantity);
  if (!Number.isSafeInteger(sourceQuantity) || sourceQuantity <= 0) return 'Invalid stored UPI quantity; manual review required.';
  if (scan.parsed?.quantityProvided && Number(scan.quantity) !== sourceQuantity) return 'Encoded quantity differs from eligible UPI stock; manual review required.';
  scan.qty = scan.quantity = sourceQuantity;
  scan.transactionQuantity = sourceQuantity;
  if (location.partNumber) {
    scan.partNumber = location.partNumber;
    scan.normalizedPartNumber = location.partNumber;
    scan.part = location.partNumber;
  }
  if (location.status === 'OUTWARD') return UPI_ALREADY_OUTWARD_MESSAGE;
  if (location.status === 'FITTED' && scan.scanType === 'FITTED') return UPI_ALREADY_FITTED_MESSAGE;
  if (location.status === 'FITTED' && scan.scanType === 'OUTWARD') {
    scan._upiCurrentLocation = location;
    scan._upiSourceLocationType = 'WORKSHOP';
    scan._upiSourceRow = location.row;
    scan.binLocation = '';
    scan.stockDeductedFromBin = '';
    return null;
  }
  if (location.status !== 'AVAILABLE' || location.locationType !== 'BIN' || !location.binLocation) {
    return scan.scanType === 'OUTWARD' ? OUTWARD_SCANNED_STOCK_REQUIRED_MESSAGE : UPI_LOCATION_REQUIRED_MESSAGE;
  }
  scan._upiCurrentLocation = location;
  scan._upiSourceLocationType = 'BIN';
  scan._upiSourceRow = location.row;
  scan.binLocation = location.binLocation;
  scan.stockDeductedFromBin = location.binLocation;
  scan.sourceBin = location.binLocation;
  return null;
}

function scanIdentityScope(filter = {}, scan = {}) {
  const dealerCode = upper(scan.dealerCode || '');
  const auditId = clean(scan.auditId || '');
  if (dealerCode) filter.dealerCode = dealerCode;
  if (auditId) filter.auditId = auditId;
  return filter;
}

function identityUserKey(scan = {}) {
  return clean(scan.userId || scan.loginId || scan.userName || scan.staffName);
}

function identitySessionKey(scan = {}) {
  return clean(scan.auditId || scan.sessionId || scan.auditSessionId || '');
}

async function activeAuditForDealer(dealerCode = '') {
  const code = upper(dealerCode);
  return code ? getActiveAudit({ dealerCode: code }) : null;
}

function noActiveAuditMessage(dealerCode = '') {
  const code = upper(dealerCode);
  return code
    ? `No active audit found for dealer ${code}. Please start audit from PC Admin.`
    : 'No active audit found. Please start audit from PC Admin.';
}

function inboundAcceptedFilter(raw, scan = {}) {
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
  }, scan);
}

function outwardDoneFilter(raw, scan = {}) {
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
  }, scan);
}

function scanRole(req, scan = {}) {
  if (req.user) return auth.normalizeRole(req.user.role);
  return '';
}

function scanUserName(req, scan = {}) {
  return clean(scan.userName || scan.staffName || scan.source?.userName || scan.source?.staffName || req.user?.name || req.user?.username || req.user?.email);
}

function roleScanError(role, scanType) {
  if (!role) return '';
  const normalizedRole = auth.normalizeRole(role);
  if (['admin', 'super_admin'].includes(normalizedRole)) return '';
  if (['audit_user', 'mobile_user'].includes(normalizedRole)) return '';
  if (role === 'outward_counter') return scanType === 'OUTWARD' ? '' : 'Outward Counter can only perform OUTWARD scans';
  if (role === 'scanner') return scanType === 'OUTWARD' ? 'Scanner users cannot perform OUTWARD scans' : '';
  return '';
}

function scanPermissionError(user, scanType) {
  const role = auth.normalizeRole(user?.role);
  if (!user || role === 'super_admin') return '';

  const permissionByType = {
    INWARD: 'canScanInward',
    OUTWARD: 'canScanOutward',
    FITTED: 'canScanFitted',
    DAMAGE: 'canScanDamage',
    VERIFICATION: 'canVerifyParts'
  };
  const permission = permissionByType[upper(scanType)];
  if (permission && user.permissions?.[permission] !== true) {
    return `Your account is not permitted to perform ${upper(scanType)} scans.`;
  }
  return '';
}

function logSync(stage, details = {}) {
  if (!SYNC_VERBOSE_LOGS) return;
  const safeDetails = { ...details };
  if (Array.isArray(safeDetails.sample)) safeDetails.sample = safeDetails.sample.slice(0, 3);
  console.info('[SCAN_SYNC]', JSON.stringify({ stage, ...safeDetails }));
}

async function logMasterValidationFailure(scan = {}, reason = INVALID_PART_MESSAGE) {
  try {
    if (upper(scan.scanType || scan.type || '') === 'VERIFICATION') return;
    const now = scan.timestamp instanceof Date && !Number.isNaN(scan.timestamp.getTime()) ? scan.timestamp : new Date();
    const rawScannedValue = clean(scan.rawScanString || scan.rawScan || scan.rawUpi || scan.upiNo || scan.upiId);
    const recent = rawScannedValue ? await VerificationLog.findOne({
      found: false,
      rawScannedValue,
      dealerCode: upper(scan.dealerCode),
      deviceId: clean(scan.deviceId),
      time: { $gte: new Date(now.getTime() - 5000) }
    }).sort({ time: -1 }) : null;
    if (recent) {
      recent.repeatCount = Number(recent.repeatCount || 1) + 1;
      recent.time = now;
      await recent.save();
      return;
    }
    await VerificationLog.create({
      partNumber: normalizePartNumber(scan.partNumber || scan.part || ''),
      extractedPartNumber: normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part || ''),
      rawScannedValue,
      found: false,
      dealerCode: upper(scan.dealerCode),
      deviceId: clean(scan.deviceId),
      userId: clean(scan.userId),
      loginId: clean(scan.loginId),
      scannedBy: clean(scan.staffName || scan.loginId || scan.userId),
      staffName: clean(scan.staffName),
      scanType: upper(scan.scanType || scan.type),
      source: normalizeSource(scan.source?.source || scan.source?.scanSource || scan.source, 'mobile'),
      binLocation: upper(scan.binLocation || scan.bin),
      reason: reason || INVALID_PART_MESSAGE,
      repeatCount: 1,
      time: now
    });
  } catch (error) {
    logSync('verification log write failed', { message: error.message, reason, scanId: scan.uniqueScanId || scan.scanId });
  }
}

function scanPublicDebug(scan = {}) {
  return {
    id: scan._id,
    uniqueScanId: scan.uniqueScanId,
    scanId: scan.scanId,
    clientScanId: scan.clientScanId,
    clientSyncKey: scan.clientSyncKey,
    qrFingerprint: scan.qrFingerprint,
    partNumber: scan.partNumber || scan.part,
    dealerCode: scan.dealerCode,
    auditId: scan.auditId,
    qty: scan.qty,
    scanType: scan.scanType || scan.type,
    bin: scan.binLocation || scan.bin,
    syncKey: scan.syncKey,
    syncStatus: scan.syncStatus,
    deviceId: scan.deviceId,
    timestamp: scan.timestamp,
    scanTime: scan.scanTime || scan.timestamp,
    createdAt: scan.createdAt,
    updatedAt: scan.updatedAt,
    mrp: Number(scan.mrp || 0),
    scanMRP: Number(scan.scanMRP || 0),
    manualMRP: Number(scan.manualMRP || 0),
    valuationMRP: Number(scan.valuationMRP || scan.mrp || 0),
    valuationSource: scan.valuationSource || '',
    warnings: scan.warnings || [],
    masterFound: Boolean(scan.masterFound || scan.masterMatch || scan.isMasterMatched)
  };
}

function incomingScansFromBody(body = {}) {
  if (Array.isArray(body)) return body;
  const arrayKeys = ['records', 'scans', 'items', 'data', 'inventory', 'inventoryItems', 'pendingRecords'];
  for (const key of arrayKeys) {
    if (Array.isArray(body[key])) return body[key];
  }
  return Object.keys(body || {}).length ? [body] : [];
}

function firstValue(item = {}, keys = []) {
  for (const key of keys) {
    const value = item[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') return value;
  }
  return '';
}

function normalizeCategory(value) {
  const text = clean(value).replace(/\s+/g, ' ');
  if (!text) return '';
  const acronyms = new Set(['HDX', 'HHML', 'B2S2', 'HGP', 'HGO']);
  return text.split(' ').map((word) => {
    const upperWord = word.toUpperCase();
    if (acronyms.has(upperWord)) return upperWord;
    if (/^[A-Z0-9]+$/.test(word) || /^[a-z0-9]+$/.test(word)) return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    return word;
  }).join(' ');
}

function normalizePartNumber(value) {
  return normalizePartNo(value);
}

function isValidPartNumber(value) {
  const part = normalizePartNumber(value);
  return /^[A-Z0-9][A-Z0-9._/-]{2,39}$/.test(part) && !/^UPI$/i.test(part);
}

function normalizeSource(value, fallback = 'mobile') {
  const source = clean(value || fallback).toLowerCase();
  if (/manual/.test(source)) return 'manual';
  if (/ocr|ai/.test(source)) return 'ocr_label';
  if (/^qr$|qr[_\s-]*scan/.test(source)) return 'qr';
  if (/barcode/.test(source)) return 'barcode';
  if (/camera|mobile/.test(source)) return 'mobile';
  if (['manual', 'scanner', 'import', 'api', 'ocr_label', 'qr'].includes(source)) return source;
  return fallback;
}

function optionalNumber(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(String(value).replace(/,/g, '').trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

function booleanFlag(value) {
  if (value === undefined || value === null || value === '') return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const text = String(value).trim().toLowerCase();
  return ['true', '1', 'yes', 'y', 'on'].includes(text);
}

function numericValue(value, fallback = 0) {
  if (inventory.numberValue) return inventory.numberValue(value, fallback);
  const parsed = optionalNumber(value);
  return parsed === undefined ? fallback : parsed;
}

function requestedQuantity(scan = {}, fallback = 1) {
  const source = scan.source && typeof scan.source === 'object' ? scan.source : {};
  const value = firstValue(source, ['qty', 'quantity', 'count'])
    || firstValue(scan, ['qty', 'quantity', 'count'])
    || fallback;
  const qty = Math.abs(numericValue(value, fallback));
  return qty > 0 ? qty : fallback;
}

function hasScanFlag(scan = {}, keys = []) {
  const source = scan.source && typeof scan.source === 'object' ? scan.source : {};
  return keys.some((key) => booleanFlag(scan[key]) || booleanFlag(source[key]));
}

function publicScanRow(scan = {}) {
  return inventory.publicScan ? inventory.publicScan(scan) : scan;
}

function invalidateScanCaches(scan = {}, extraTags = []) {
  const dealerCode = upper(scan.dealerCode || '');
  const auditId = clean(scan.auditId || '');
  invalidateCache({
    tags: Array.from(new Set(['scan', 'report', 'dashboard', 'mobile', ...[].concat(extraTags || []).map((tag) => clean(tag)).filter(Boolean)])),
    scope: dealerCode || auditId ? { dealerCode, auditId } : {}
  });
}

function manualDuplicatePayload(existing = {}, requestedQty = 1) {
  if (typeof inventory.manualDuplicatePayload === 'function') {
    return inventory.manualDuplicatePayload(existing, requestedQty);
  }
  const partNumber = normalizePartNumber(existing.normalizedPartNumber || existing.partNumber || existing.part || '');
  const binLocation = upper(existing.binLocation || existing.bin || '');
  const existingQty = numericValue(existing.qty !== undefined ? existing.qty : existing.quantity, 0);
  const addQty = Math.abs(numericValue(requestedQty, 1));
  return {
    manualDuplicate: true,
    partNumber,
    binLocation,
    existingQty,
    requestedQty: addQty,
    message: `Part ${partNumber} is already available in bin ${binLocation}. Current quantity: ${existingQty}. Do you want to add ${addQty} more?`
  };
}

async function addFittedQuantity(existing = {}, scan = {}, req = {}) {
  if (!req.user || auth.normalizeRole(req.user.role) !== 'admin') return { error: 'Admin permission required.' };
  if (existing.isDeleted === true) return { error: 'Deleted scans must be restored before quantity can be changed.' };
  if (fittedStock.fittedStatus(existing) !== 'FITTED_PENDING') return { error: `Cannot add quantity to a fitted part marked ${fittedStock.fittedStatus(existing)}.` };
  const addQty = requestedQuantity(scan, 1);
  if (!(addQty > 0)) return { error: 'Quantity to add must be greater than zero.' };
  const updated = await scanModification.updateScan(existing, {
    $inc: { qty: addQty, quantity: addQty, fittedQty: addQty },
    $set: {
      fittedLocation: 'VEHICLE',
      status: 'FITTED_PENDING',
      syncStatus: 'synced',
      synced: true,
      isSynced: true
    }
  }, req, {
    action: 'UPDATE',
    reason: scan.reason || scan.source?.reason,
    remarks: scan.remarks || scan.source?.remarks
  });
  const publicRow = publicScanRow(updated || existing);
  const io = req.io || (req.app && typeof req.app.get === 'function' ? req.app.get('io') : null);
  invalidateScanCaches(publicRow);
  if (io) {
    io.emit('scan:saved', publicRow);
    io.emit('inventory:update', { reason: 'fitted-quantity-added', scan: publicRow, dealerCode: publicRow.dealerCode || '', auditId: publicRow.auditId || '', at: new Date() });
    io.emit('reports:update', { reason: 'fitted-quantity-added', scan: publicRow, dealerCode: publicRow.dealerCode || '', auditId: publicRow.auditId || '', at: new Date() });
    io.emit('stats:update');
  }
  return { updated: publicRow, addQty };
}

function duplicateResult(policy = {}, scan = {}) {
  const existing = policy.existing || scan;
  return {
    status: policy.status || 'duplicate',
    httpStatus: 409,
    scan: existing,
    existing,
    error: policy.message || policy.reason || 'Duplicate scan skipped',
    message: policy.message || policy.reason || 'Duplicate scan skipped',
    duplicate: true,
    skipped: true,
    upiDuplicate: Boolean(policy.upiDuplicate),
    manualDuplicate: Boolean(policy.manualDuplicate),
    fittedDuplicate: Boolean(policy.fittedDuplicate),
    requestedQty: policy.requestedQty,
    existingQty: policy.existingQty,
    binLocation: policy.binLocation || upper(existing.binLocation || existing.bin || scan.binLocation || scan.bin || ''),
    partNumber: policy.partNumber || normalizePartNumber(existing.normalizedPartNumber || existing.partNumber || existing.part || scan.partNumber || scan.part || ''),
    reason: policy.reason || ''
  };
}

async function confirmedDuplicateUpdate(policy = {}, scan = {}, req = {}) {
  const source = scan.source && typeof scan.source === 'object' ? scan.source : {};
  if (policy.manualDuplicate && hasScanFlag(scan, ['addManualQuantity', 'confirmAddQuantity'])) {
    if (typeof inventory.addManualQuantity !== 'function') {
      return { status: 'failed', httpStatus: 400, scan: policy.existing || scan, error: 'Manual quantity update is not available.' };
    }
    const addQty = requestedQuantity(scan, 1);
    let result;
    try {
      result = await inventory.addManualQuantity(policy.existing, {
        ...source,
        ...scan,
        qty: addQty,
        quantity: addQty,
        manualAddRequestId: source.manualAddRequestId || scan.manualAddRequestId || scan.uniqueScanId || scan.scanId || scan.clientScanId || scan.syncKey
      }, req);
    } catch (error) {
      return { status: 'failed', httpStatus: error.status || 500, scan: policy.existing || scan, error: error.message };
    }
    if (result.error) return { status: 'failed', httpStatus: 400, scan: policy.existing || scan, error: result.error };
    const newQty = numericValue(result.updated.qty !== undefined ? result.updated.qty : result.updated.quantity, 0);
    return {
      status: 'synced',
      httpStatus: 200,
      scan: result.updated,
      updated: true,
      duplicate: false,
      alreadyApplied: Boolean(result.alreadyApplied),
      addedQuantity: result.alreadyApplied ? 0 : result.addQty,
      newQuantity: newQty,
      error: '',
      message: result.alreadyApplied
        ? `Quantity was already added. Current quantity: ${newQty}.`
        : `Added ${result.addQty} more. New quantity: ${newQty}.`
    };
  }
  if (policy.fittedDuplicate && hasScanFlag(scan, ['addFittedQuantity', 'confirmAddQuantity'])) {
    let result;
    try {
      result = await addFittedQuantity(policy.existing, scan, req);
    } catch (error) {
      return { status: 'failed', httpStatus: error.status || 500, scan: policy.existing || scan, error: error.message };
    }
    if (result.error) return { status: 'failed', httpStatus: 400, scan: policy.existing || scan, error: result.error };
    const newQty = numericValue(result.updated.qty !== undefined ? result.updated.qty : result.updated.quantity, 0);
    return {
      status: 'synced',
      httpStatus: 200,
      scan: result.updated,
      updated: true,
      duplicate: false,
      alreadyApplied: false,
      addedQuantity: result.addQty,
      newQuantity: newQty,
      error: '',
      message: 'Fitted part quantity updated for this vehicle/job card'
    };
  }
  return null;
}

function valuationFields({ masterPrice = null, master = null, qty = 0 } = {}) {
  const price = masterPrice || priceFromPartMasterRecord(master);
  return masterPriceScanFields(price, qty);
}

function zeroMasterBarcodePrice(scan, validation) {
  const amount = Number(scan.barcodeMRP);
  if (!validation?.price || Number(validation.price.dlc || 0) > 0
    || !Number.isFinite(amount) || amount <= 0 || amount > 10000000) return null;
  const parsed = require('../utils/scanParser').parseScannedCode(scan.rawScanString);
  if (!parsed.success || !['UPI', 'HERO_QR'].includes(parsed.type)
    || normalizePartNo(parsed.partNumber) !== normalizePartNo(scan.partNumber)
    || parsed.mrp !== amount) return null;
  return Math.round(amount * 100) / 100;
}

async function fillZeroMasterPriceFromBarcode(scan, validation, req) {
  const amount = zeroMasterBarcodePrice(scan, validation);
  if (amount === null) return null;
  const partNumber = normalizePartNo(scan.partNumber);
  const dealerCode = upper(scan.dealerCode);
  const scope = { $and: [
    { $or: [{ normalizedPartNumber: partNumber }, { partNumber }] },
    { $or: [{ dealerCode }, { dealerCode: null }, { dealerCode: '' }, { dealerCode: 'ALL' }] },
    { activeStatus: { $ne: false } },
    { dlc: { $in: [0, '0', '', null] } }
  ] };
  const updated = await withDatabaseTransaction(async () => {
    const matches = await MasterCatalogue.find(scope).sort({ updatedAt: -1 }).limit(25).lean();
    const target = matches.find((row) => upper(row.dealerCode) === dealerCode) || matches[0];
    if (!target) return null;
    const mrp = Number(target.mrp) > 0 ? Number(target.mrp) : amount;
    const row = await MasterCatalogue.findOneAndUpdate({ _id: target._id, ...scope, mrp: target.mrp ?? null },
      { $set: { mrp, dlc: amount, dlcPriceSource: 'UPI_SCAN_FALLBACK', dlcSourceBarcode: scan.rawScanString } }, { new: true }).lean();
    if (row) await ScanAuditLog.create({
      action: 'AUTO_FILL_ZERO_MASTER_PRICE', scanId: scan.uniqueScanId,
      dealerCode, partNumber, deviceId: scan.deviceId || '',
      performedByUserId: req.user?.id || req.user?._id || '',
      performedByUsername: req.user?.username || '',
      reason: 'Missing Part Master DLC filled from verified UPI price; existing MRP preserved.',
      oldData: { mrp: target.mrp ?? 0, dlc: target.dlc ?? 0 },
      newData: { mrp, dlc: amount, source: 'UPI_SCAN_FALLBACK', rawBarcode: scan.rawScanString }
    });
    return row;
  });
  if (updated) {
    invalidateCache({ tags: ['master', 'catalogue', 'search', 'report', 'dashboard'] });
    req.io?.emit('master:update', { dealerCode, partNumber });
  }
  return getPriceFromPartMaster(partNumber, dealerCode, { exact: true });
}

async function backfillDuplicateMrp(existing = {}, scan = {}, options = {}) {
  // Duplicate detection must not mutate a saved scan. Price corrections go
  // through the explicit Admin correction endpoint, which requires a reason
  // and writes a before/after ScanAuditLog snapshot.
  void scan;
  void options;
  return existing;
}

function makeScanId(item = {}, timestamp = new Date()) {
  const explicit = clean(item.scanId || item.uniqueScanId || item.mobileScanId || item.localId);
  if (explicit) return explicit;
  if (randomUUID) return randomUUID();
  const deviceId = clean(item.deviceId || 'DEVICE').replace(/\s+/g, '-');
  const time = timestamp instanceof Date && !Number.isNaN(timestamp.getTime()) ? timestamp.getTime() : Date.now();
  return `${deviceId}-${time}-${Math.random().toString(36).slice(2, 10)}`;
}

function ackMetaFromScan(scan = {}, row = 0) {
  const source = scan.source && typeof scan.source === 'object' ? scan.source : {};
  const clientScanId = clean(scan.clientScanId || source.clientScanId || source.localId || source.mobileScanId || source.scanId || source.uniqueScanId);
  const clientSyncKey = clean(scan.clientSyncKey || source.clientSyncKey || source.localSyncKey || source.syncKey || clientScanId);
  const scanId = clean(scan.uniqueScanId || scan.scanId || clientScanId);
  return {
    row,
    scanId,
    uniqueScanId: scanId,
    clientScanId,
    clientSyncKey,
    localId: clientScanId,
    mobileScanId: clientScanId,
    syncKey: clean(scan.syncKey || clientSyncKey),
    partNumber: clean(scan.partNumber || scan.part),
    upiId: clean(scan.upiId || scan.upiNo),
    dealer: clean(scan.dealerCode)
  };
}

function ackList(meta = {}) {
  const list = Array.isArray(meta.acks) && meta.acks.length ? meta.acks : [meta];
  return list.map((item) => ({
    ...item,
    clientScanId: clean(item.clientScanId || item.localId || item.mobileScanId),
    clientSyncKey: clean(item.clientSyncKey || item.localSyncKey || item.syncKey || item.clientScanId || item.localId)
  }));
}

function syncLogFromAck(scan = {}, meta = {}, status = 'inserted', errorMessage = '') {
  const uniqueScanId = clean(scan.uniqueScanId || scan.scanId || meta.uniqueScanId || meta.scanId);
  const clientScanId = clean(meta.clientScanId || meta.localId || meta.mobileScanId || scan.clientScanId);
  const clientSyncKey = clean(meta.clientSyncKey || scan.clientSyncKey || clientScanId);
  return {
    time: new Date(),
    partNumber: clean(scan.partNumber || scan.part || meta.partNumber),
    upiId: clean(scan.upiId || scan.upiNo || meta.upiId),
    dealer: clean(scan.dealerCode || meta.dealer),
    syncKey: clean(scan.syncKey || meta.syncKey || clientSyncKey || uniqueScanId),
    scanId: clean(meta.scanId || uniqueScanId),
    uniqueScanId,
    clientScanId,
    clientSyncKey,
    localId: clientScanId,
    mobileScanId: clientScanId,
    serverRecordId: clean(scan._id || scan.id || scan.serverRecordId),
    serverUpdatedAt: scan.updatedAt || null,
    ...(scan.qty !== undefined || scan.quantity !== undefined
      ? { quantity: numericValue(scan.qty !== undefined ? scan.qty : scan.quantity, 0) }
      : {}),
    binLocation: clean(scan.binLocation || scan.bin),
    status,
    errorMessage
  };
}

function mobileTimestamp(item = {}) {
  return firstValue(item, [
    'timestamp',
    'scanTime',
    'scannedAt',
    'scanDateTime',
    'dateTime',
    'createdAt',
    'localCreatedAt',
    'localTimestamp'
  ]);
}

function scanTimestamp(item = {}) {
  return item.serverReceivedAt instanceof Date && !Number.isNaN(item.serverReceivedAt.getTime())
    ? item.serverReceivedAt
    : new Date();
}

function liveCutoff() {
  return new Date(Date.now() - 30 * 1000);
}

function normalizeScan(item = {}) {
  const serverReceivedAt = item.serverReceivedAt instanceof Date && !Number.isNaN(item.serverReceivedAt.getTime())
    ? item.serverReceivedAt
    : new Date();
  const receivedMobileTimestamp = mobileTimestamp(item);
  const explicitScanId = clean(item.scanId || item.uniqueScanId || item.mobileScanId || item.localId);
  const clientScanId = clean(item.clientScanId || item.localId || item.mobileScanId || explicitScanId);
  const clientSyncKey = clean(item.clientSyncKey || item.localSyncKey || item.syncKey || clientScanId);
  const rawScan = String(firstValue(item, [
    'rawDecodedValue',
    'rawScanString',
    'rawScan',
    'rawBarcode',
    'rawScanValue',
    'barcode',
    'barcodeValue',
    'scanValue',
    'scanText',
    'raw'
  ]));
  const parsed = inventory.parseRawScan(rawScan);
  const timestamp = scanTimestamp({ ...item, serverReceivedAt });
  const dealerCode = upper(item.dealerCode || item.dealer || item.dealerId || parsed.dealerCode);
  const scanSource = normalizeSource(item.source?.source || item.source?.scanSource || item.scanSource || item.source, 'mobile');
  const rawHasValue = Boolean(rawScan);
  const explicitPartNumber = firstValue(item, ['partNumber', 'partNo', 'part', 'sku', 'itemCode']);
  const explicitPart = normalizePartNumber(explicitPartNumber);
  const parsedPart = normalizePartNumber(parsed.part);
  const partNumber = scanSource === 'manual'
    ? normalizePartNumber(explicitPart || parsedPart)
    : parsed.qrParsed && parsedPart
      ? parsedPart
    : normalizePartNumber(
      (explicitPart && isValidPartNumber(explicitPart) ? explicitPart : '') ||
      (parsedPart && isValidPartNumber(parsedPart) ? parsedPart : '') ||
      (rawHasValue ? '' : explicitPart)
    );
  const scanType = normalizeScanType(item.scanType || item.action || item.type || item.movement || parsed.type || 'INWARD');
  const binLocation = clean(item.binLocation || item.bin || item.location || parsed.bin);
  const regdNo = upper(item.regdNo || item.regNo || item.registrationNo || item.regdNumber || item.vehicleRegNo);
  const jobCardNo = upper(item.jobCardNo || item.jobcardNo || item.jobCard || item.jobcard || item.jobNo);
  const upiId = clean(item.upiNo || item.upiId || item.upiID || item.upiSequence || item.upiScanId || item.transactionId || item.txnId || inventory.extractUpiId(item, parsed));
  const upiNo = upiId;
  const syncKey = clean(item.syncKey || inventory.buildSyncKey({ dealerCode, upiId, partNumber, scanType, timestamp }));
  const requestedQuantity = firstValue(item, ['quantity', 'qty', 'count']);
  const quantityResolution = inventory.resolveScanQuantity(parsed, requestedQuantity);
  // A unique UPI represents one physical unit. Keep that rule for ordinary
  // UPI scans while allowing an explicitly encoded quantity on fixed D labels.
  const uniqueUpiScan = Boolean(upiId) && scanSource !== 'manual' && !parsed.quantityProvided;
  const quantity = uniqueUpiScan ? 1 : quantityResolution.quantity;
  const idSource = scanSource === 'manual'
    ? { deviceId: item.deviceId }
    : { ...item, deviceId: item.deviceId };
  const uniqueScanId = explicitScanId || makeScanId(idSource, timestamp);
  const smartBinExistingBins = Array.isArray(item.smartBinExistingBins) ? item.smartBinExistingBins : [];
  const smartBinCurrentBin = clean(
    item.smartBinCurrentBin ||
    item.smartBinOriginalBin ||
    item.smartBinSourceBin ||
    item.binLocation ||
    item.bin ||
    ''
  );
  const smartBinSelectedBin = clean(
    item.smartBinSelectedBin ||
    item.smartBinChosenBin ||
    item.smartBinFinalBin ||
    item.binLocation ||
    item.bin ||
    ''
  );
  const smartBinAllowMultipleLocations = item.smartBinAllowMultipleLocations === undefined
    ? undefined
    : booleanFlag(item.smartBinAllowMultipleLocations);
  const smartBinMaxAllowedLocationsPerPart = item.smartBinMaxAllowedLocationsPerPart === undefined
    ? undefined
    : Math.max(1, numericValue(item.smartBinMaxAllowedLocationsPerPart, 3) || 3);
  const smartBinReasonRequired = item.smartBinReasonRequired === undefined
    ? undefined
    : booleanFlag(item.smartBinReasonRequired);
  return {
    source: item,
    serverReceivedAt,
    mobileReceivedTime: receivedMobileTimestamp,
    mobileReceivedTimeUtc: validTimestamp(receivedMobileTimestamp)?.toISOString() || '',
    scanSource,
    parsed,
    clientScanId,
    clientSyncKey,
    syncKey,
    uniqueScanId,
    scanId: uniqueScanId,
    scanIdProvided: Boolean(explicitScanId),
    partNumber,
    normalizedPartNumber: partNumber,
    partName: clean(item.partDescription || item.partName),
    partDescription: clean(item.partDescription || item.partName),
    binLocation,
    regdNo,
    jobCardNo,
    isFitted: scanType === 'FITTED',
    fittedQty: scanType === 'FITTED' ? quantity : 0,
    autoDetectedBin: item.autoDetectedBin === true || String(item.autoDetectedBin).toLowerCase() === 'true',
    binSelectionMode: upper(item.binSelectionMode),
    stockDeductedFromBin: upper(item.stockDeductedFromBin),
    quantity,
    barcodeError: quantityResolution.error,
    quantitySource: quantityResolution.encoded ? 'encoded' : requestedQuantity !== '' && requestedQuantity != null ? 'request' : 'default',
    mrp: undefined,
    mrpProvided: false,
    dlc: undefined,
    dlcProvided: false,
    scanType,
    upiId,
    upiNo,
    rawScanString: rawScan || (scanSource === 'manual' ? partNumber : ''),
    dealerCode,
    dealerName: clean(item.dealerName),
    auditId: clean(item.auditId || parsed.auditId),
    staffName: clean(item.staffName || parsed.staffName),
    userName: clean(item.userName || item.staffName || parsed.userName || parsed.staffName),
    role: clean(item.role),
    userId: clean(item.userId || item.userID || item.user || item.loginId || item.username),
    loginId: clean(item.loginId || item.username || item.userId || item.user),
    deviceId: clean(item.deviceId),
    deviceName: clean(item.deviceName || item.device || item.model),
    timestamp,
    smartBinEnabled: item.smartBinEnabled === undefined ? undefined : Boolean(item.smartBinEnabled),
    smartBinDecision: clean(item.smartBinDecision || ''),
    smartBinReason: clean(item.smartBinReason || ''),
    smartBinSuggestedBin: clean(item.smartBinSuggestedBin || ''),
    smartBinSelectedBin,
    smartBinCurrentBin,
    smartBinExistingBins,
    smartBinAllowMultipleLocations,
    smartBinMaxAllowedLocationsPerPart,
    smartBinReasonRequired,
    smartBinCheckedAt: clean(item.smartBinCheckedAt || ''),
    smartBinDecisionAt: clean(item.smartBinDecisionAt || ''),
    smartBinDecisionBy: clean(item.smartBinDecisionBy || item.userName || item.staffName || item.loginId || item.username || ''),
    smartBinAuditTrail: item.smartBinAuditTrail && typeof item.smartBinAuditTrail === 'object'
      ? item.smartBinAuditTrail
      : {
          enabled: item.smartBinEnabled === undefined ? undefined : Boolean(item.smartBinEnabled),
          decision: clean(item.smartBinDecision || ''),
          reason: clean(item.smartBinReason || ''),
          suggestedBin: clean(item.smartBinSuggestedBin || ''),
          selectedBin: smartBinSelectedBin,
          currentBin: smartBinCurrentBin,
          existingBins: smartBinExistingBins,
          allowMultipleLocations: smartBinAllowMultipleLocations,
          maxAllowedLocationsPerPart: smartBinMaxAllowedLocationsPerPart,
          reasonRequired: smartBinReasonRequired,
          checkedAt: clean(item.smartBinCheckedAt || ''),
          decisionAt: clean(item.smartBinDecisionAt || ''),
          decisionBy: clean(item.smartBinDecisionBy || item.userName || item.staffName || item.loginId || item.username || '')
        }
  };
}

function smartBinAuditFields(scan = {}) {
  const existingBins = Array.isArray(scan.smartBinExistingBins) ? scan.smartBinExistingBins : [];
  const selectedBin = clean(scan.smartBinSelectedBin || scan.binLocation || scan.bin || '');
  const currentBin = clean(scan.smartBinCurrentBin || scan.binLocation || scan.bin || '');
  const decisionBy = clean(scan.smartBinDecisionBy || scan.userName || scan.staffName || scan.loginId || scan.username || scan.userId || '');
  const hasSmartBinData = Boolean(
    clean(scan.smartBinDecision || '') ||
    clean(scan.smartBinReason || '') ||
    clean(scan.smartBinSuggestedBin || '') ||
    clean(scan.smartBinLocationType || '') ||
    scan.smartBinAllowMultipleLocations !== undefined ||
    scan.smartBinMaxAllowedLocationsPerPart !== undefined ||
    scan.smartBinReasonRequired !== undefined ||
    scan.smartBinIsSecondaryLocation !== undefined ||
    clean(scan.smartBinCheckedAt || '') ||
    clean(scan.smartBinDecisionAt || '') ||
    decisionBy ||
    existingBins.length ||
    (scan.smartBinAuditTrail && typeof scan.smartBinAuditTrail === 'object' && Object.keys(scan.smartBinAuditTrail).length)
  );
  if (!hasSmartBinData) return {};
  const trail = scan.smartBinAuditTrail && typeof scan.smartBinAuditTrail === 'object'
    ? scan.smartBinAuditTrail
    : {
        enabled: scan.smartBinEnabled === undefined ? undefined : Boolean(scan.smartBinEnabled),
        decision: clean(scan.smartBinDecision || ''),
        reason: clean(scan.smartBinReason || ''),
        suggestedBin: clean(scan.smartBinSuggestedBin || ''),
        selectedBin,
        currentBin,
        locationType: clean(scan.smartBinLocationType || ''),
        isSecondaryLocation: scan.smartBinIsSecondaryLocation,
        existingBins,
        allowMultipleLocations: scan.smartBinAllowMultipleLocations,
        maxAllowedLocationsPerPart: scan.smartBinMaxAllowedLocationsPerPart,
        reasonRequired: scan.smartBinReasonRequired,
        checkedAt: clean(scan.smartBinCheckedAt || ''),
        decisionAt: clean(scan.smartBinDecisionAt || ''),
        decisionBy
      };
  return {
    smartBinEnabled: scan.smartBinEnabled === undefined ? undefined : Boolean(scan.smartBinEnabled),
    smartBinDecision: clean(scan.smartBinDecision || ''),
    smartBinReason: clean(scan.smartBinReason || ''),
    smartBinSuggestedBin: clean(scan.smartBinSuggestedBin || ''),
    smartBinSelectedBin: selectedBin,
    smartBinCurrentBin: currentBin,
    smartBinLocationType: clean(scan.smartBinLocationType || ''),
    smartBinIsSecondaryLocation: scan.smartBinIsSecondaryLocation,
    smartBinExistingBins: existingBins,
    smartBinAllowMultipleLocations: scan.smartBinAllowMultipleLocations,
    smartBinMaxAllowedLocationsPerPart: scan.smartBinMaxAllowedLocationsPerPart,
    smartBinReasonRequired: scan.smartBinReasonRequired,
    smartBinCheckedAt: clean(scan.smartBinCheckedAt || ''),
    smartBinDecisionAt: clean(scan.smartBinDecisionAt || ''),
    smartBinDecisionBy: decisionBy,
    smartBinAuditTrail: trail
  };
}

function smartBinDecisionAction(scan = {}) {
  return upper(scan.smartBinDecision || scan.smartBinAction || scan.smartBinOverride || '');
}

function smartBinDecisionAllowsNewLocation(action = '') {
  return ['SAVE_NEW_BIN', 'CONTINUE_NEW', 'ADD_ADDITIONAL'].includes(upper(action));
}

function smartBinDecisionUsesExisting(action = '') {
  return ['USE_EXISTING', 'USE_EXISTING_BIN'].includes(upper(action));
}

function smartBinPromptMessage({ partNumber = '', partDescription = '', existingBins = [], existingBin = '', newBin = '' } = {}) {
  const bins = Array.isArray(existingBins)
    ? existingBins.map((row) => clean(row && row.binLocation ? row.binLocation : '')).filter(Boolean)
    : [];
  const existingBinLabel = clean(existingBin || bins[0] || '') || '-';
  const newBinLabel = clean(newBin || '') || '-';
  void partDescription;
  return `PART ${clean(partNumber || '-') || '-'} IS AVAILABLE IN BIN ${existingBinLabel}\n\nWill you continue scanning in ${existingBinLabel} or continue with ${newBinLabel}?`;
}

async function smartBinWarningForScan(scan = {}) {
  const dealerCode = upper(scan.dealerCode || '');
  const auditId = clean(scan.auditId || '');
  const partNumber = normalizePartNo(scan.partNumber || scan.part || '');
  const currentBin = clean(scan.binLocation || scan.bin || '');
  const scanType = upper(scan.scanType || scan.type || '');
  const eligibleTypes = new Set(['INWARD', 'DAMAGE', 'AUDIT']);
  // Manual inward entry requires a placement choice. Other capture paths
  // already choose their bin and retain their existing opt-in suggestion flow.
  if (!(isManualEntry(scan) && scanType === 'INWARD') && scan.smartBinEnabled !== true) return null;
  if (!dealerCode || !auditId || !partNumber || !currentBin || !eligibleTypes.has(scanType)) {
    return null;
  }

  const settings = smartBinSettingsRoute.readSettings
    ? await smartBinSettingsRoute.readSettings().catch(() => null)
    : null;

  const suggestion = await getSmartBinSuggestion({
    dealerCode,
    auditId,
    partNumber,
    binLocation: currentBin
  }, {
    // The part/bin projection is updated for every committed scan.  Rebuilding
    // it from the complete inventory ledger before each manual save made a
    // smart-bin confirmation much slower as scan history grew.  If a
    // projection is missing, getSmartBinSuggestion still bootstraps it from
    // inventory before returning a choice.
    refresh: false,
    promptOnLastBin: isManualEntry(scan) && scanType === 'INWARD',
    settings: settings || {}
  }).catch(() => null);

  if (!suggestion || !suggestion.shouldPrompt) return null;
  const existingBins = Array.isArray(suggestion.existingBins) ? suggestion.existingBins : [];
  const partDescription = clean(scan.partDescription || scan.partName || scan.description || '');
  const existingBin = clean(suggestion.existingBin || (existingBins[0] && existingBins[0].binLocation) || currentBin || '');
  const newBin = clean(suggestion.newBin || currentBin || '');
  const message = clean(suggestion.message || smartBinPromptMessage({ partNumber, partDescription, existingBins, existingBin, newBin }));
  return {
    smartBinWarning: true,
    status: 'smart_bin',
    httpStatus: 409,
    success: false,
    duplicate: false,
    skipped: true,
    message,
    partNumber,
    partDescription,
    dealerCode,
    auditId,
    currentBin,
    existingBin,
    lastBin: suggestion.lastBin,
    promptOnLastBin: suggestion.promptOnLastBin,
    newBin,
    promptTitle: 'PART ALREADY AVAILABLE IN OTHER BIN',
    suggestedBin: clean(suggestion.suggestedBin || currentBin || ''),
    existingBins,
    existingBinCount: existingBins.length,
    totalQty: Number(suggestion.totalQty || 0),
    sameBinExists: Boolean(suggestion.sameBinExists),
    shouldPrompt: true,
    smartBinSuggestion: {
      dealerCode,
      auditId,
      partNumber,
      partDescription,
      currentBin,
      existingBin,
      lastBin: suggestion.lastBin,
      promptOnLastBin: suggestion.promptOnLastBin,
      newBin,
      promptTitle: 'PART ALREADY AVAILABLE IN OTHER BIN',
      suggestedBin: clean(suggestion.suggestedBin || currentBin || ''),
      existingBins,
      existingBinCount: existingBins.length,
      totalQty: Number(suggestion.totalQty || 0),
      sameBinExists: Boolean(suggestion.sameBinExists),
      allowMultipleLocations: suggestion.allowMultipleLocations === undefined ? true : Boolean(suggestion.allowMultipleLocations),
      reasonRequired: suggestion.reasonRequired === undefined ? true : Boolean(suggestion.reasonRequired),
      maxAllowedLocationsPerPart: Math.max(1, Number(suggestion.maxAllowedLocationsPerPart || 3) || 3),
      message
    }
  };
}

function applySmartBinDecision(scan = {}, suggestion = {}, actionInput = '') {
  const action = smartBinDecisionAction({
    smartBinDecision: actionInput || scan.smartBinDecision || scan.smartBinAction || scan.smartBinOverride || ''
  });
  const currentBin = clean(scan.binLocation || scan.bin || suggestion.currentBin || '');
  const existingBins = Array.isArray(suggestion.existingBins) ? suggestion.existingBins : [];
  const selectedBin = clean(scan.smartBinSelectedBin || suggestion.selectedBin || suggestion.suggestedBin || (existingBins[0] && existingBins[0].binLocation) || currentBin);
  const checkedAt = clean(scan.smartBinCheckedAt || suggestion.checkedAt || new Date().toISOString()) || new Date().toISOString();
  const decisionAt = clean(scan.smartBinDecisionAt || new Date().toISOString()) || new Date().toISOString();
  const decisionBy = clean(scan.smartBinDecisionBy || scan.userName || scan.staffName || scan.loginId || scan.username || scan.userId || '');
  const allowMultipleLocations = suggestion.allowMultipleLocations === undefined
    ? true
    : Boolean(suggestion.allowMultipleLocations);
  const reasonRequired = suggestion.reasonRequired === undefined
    ? true
    : Boolean(suggestion.reasonRequired);
  const maxAllowedLocationsPerPart = Math.max(1, Number(suggestion.maxAllowedLocationsPerPart || 3) || 3);
  const trailBase = {
    enabled: suggestion.smartBinEnabled === undefined ? true : Boolean(suggestion.smartBinEnabled),
    suggestedBin: clean(suggestion.suggestedBin || currentBin || ''),
    currentBin,
    existingBins,
    allowMultipleLocations,
    maxAllowedLocationsPerPart,
    reasonRequired,
    checkedAt,
    decisionAt,
    decisionBy
  };

  if (smartBinDecisionUsesExisting(action)) {
    const finalBin = selectedBin || currentBin;
    if (finalBin) {
      scan.binLocation = finalBin;
      scan.bin = finalBin;
    }
    scan.smartBinDecision = 'USE_EXISTING_BIN';
    scan.smartBinReason = clean(scan.smartBinReason || 'User selected existing bin');
    scan.smartBinSuggestedBin = clean(suggestion.suggestedBin || finalBin || currentBin || '');
    scan.smartBinSelectedBin = finalBin || selectedBin || currentBin;
    scan.smartBinCurrentBin = currentBin;
    scan.smartBinExistingBins = existingBins;
    scan.smartBinAllowMultipleLocations = allowMultipleLocations;
    scan.smartBinMaxAllowedLocationsPerPart = maxAllowedLocationsPerPart;
    scan.smartBinReasonRequired = reasonRequired;
    scan.smartBinCheckedAt = checkedAt;
    scan.smartBinDecisionAt = decisionAt;
    scan.smartBinDecisionBy = decisionBy;
    scan.smartBinLocationType = 'PRIMARY';
    scan.smartBinIsSecondaryLocation = false;
    scan.smartBinAuditTrail = {
      ...trailBase,
      decision: 'USE_EXISTING_BIN',
      reason: clean(scan.smartBinReason || 'User selected existing bin'),
      selectedBin: finalBin || selectedBin || currentBin,
      locationType: 'PRIMARY',
      isSecondaryLocation: false
    };
    return { action: 'USE_EXISTING_BIN', suggestion };
  }

  if (smartBinDecisionAllowsNewLocation(action)) {
    scan.smartBinDecision = 'SAVE_NEW_BIN';
    scan.smartBinReason = clean(scan.smartBinReason || 'User confirmed different bin') || 'User confirmed different bin';
    scan.smartBinSuggestedBin = clean(suggestion.suggestedBin || currentBin || '');
    scan.smartBinSelectedBin = currentBin;
    scan.smartBinCurrentBin = currentBin;
    scan.smartBinExistingBins = existingBins;
    scan.smartBinAllowMultipleLocations = allowMultipleLocations;
    scan.smartBinMaxAllowedLocationsPerPart = maxAllowedLocationsPerPart;
    scan.smartBinReasonRequired = reasonRequired;
    scan.smartBinCheckedAt = checkedAt;
    scan.smartBinDecisionAt = decisionAt;
    scan.smartBinDecisionBy = decisionBy;
    scan.smartBinLocationType = 'SECONDARY';
    scan.smartBinIsSecondaryLocation = true;
    scan.allowCrossBinDuplicate = true;
    scan.smartBinAuditTrail = {
      ...trailBase,
      decision: 'SAVE_NEW_BIN',
      reason: clean(scan.smartBinReason || 'User confirmed different bin') || 'User confirmed different bin',
      selectedBin: currentBin,
      locationType: 'SECONDARY',
      isSecondaryLocation: true
    };
    return { action: 'SAVE_NEW_BIN', suggestion };
  }

  return { action: '', suggestion };
}

function applyActiveAudit(scan, activeAudit) {
  if (!activeAudit) return scan;
  const dealerCode = upper(activeAudit.dealerCode);
  scan.dealerCode = dealerCode;
  scan.dealerName = clean(activeAudit.dealerName);
  scan.auditId = clean(activeAudit.auditId || activeAudit._id);
  scan.syncKey = inventory.buildSyncKey({
    dealerCode,
    upiId: scan.upiNo || scan.upiId,
    partNumber: scan.partNumber,
    scanType: scan.scanType,
    timestamp: scan.timestamp
  });
  scan.qrFingerprint = makeQrFingerprint(scan);
  scan.rawUpiHash = duplicatePolicy.rawUpiHash(scan);
  scan.globalUpiKey = duplicatePolicy.globalUpiKey(scan);
  scan.upiCode = upiCodeValue(scan);
  scan.movementType = movementTypeValue(scan);
  scan.activeInventory = activeInventoryValue(scan);
  scan.remainingQty = remainingQtyValue(scan);
  return scan;
}

function duplicateQuery(scan) {
  if (upper(scan.scanType || scan.type) === 'FITTED') {
    return (inventory.fittedAnyIdentityFilter ? inventory.fittedAnyIdentityFilter(scan) : inventory.fittedIdentityFilter(scan)) || { uniqueScanId: '__missing__' };
  }
  if (isManualEntry(scan)) {
    const scanId = clean(scan.uniqueScanId || scan.scanId);
    return scanIdentityScope({ $or: scanId ? [{ uniqueScanId: scanId }, { scanId }] : [{ uniqueScanId: '__missing__' }] }, scan);
  }
  const scanId = clean(scan.uniqueScanId || scan.scanId || scan.syncKey);
  const terms = [];
  if (scanId) terms.push({ uniqueScanId: scanId }, { scanId }, { syncKey: scanId });
  const filter = {
    $or: terms.length ? terms : [{ uniqueScanId: '__missing__' }]
  };
  return scanIdentityScope(filter, scan);
}

function isManualEntry(scan = {}) {
  return normalizeSource(scan.scanSource || scan.source?.source || scan.source?.scanSource || scan.source, 'mobile') === 'manual';
}

function shouldReuseManualBinPrompt(scan = {}, manualEntry = false) {
  return Boolean(manualEntry && upper(scan.scanType || scan.type) === 'INWARD' && !upiCodeValue(scan));
}

async function logDuplicateScan(scan = {}, existing = {}, reason = 'Duplicate scan skipped') {
  try {
    const duplicateTime = scan.timestamp instanceof Date && !Number.isNaN(scan.timestamp.getTime()) ? scan.timestamp : new Date();
    const upiCode = upiCodeValue(scan) || upiCodeValue(existing);
    const existingStatus = String(existing.scanStatus || existing.status || existing.syncStatus || '').trim();
    const duplicateCount = upiCode
      ? await DuplicateScanLog.countDocuments({
        dealerCode: upper(scan.dealerCode || existing.dealerCode),
        auditId: clean(scan.auditId || existing.auditId),
        upiCode
      })
      : 0;
    await DuplicateScanLog.create({
      scanId: clean(scan.scanId || scan.uniqueScanId),
      uniqueScanId: clean(scan.uniqueScanId || scan.scanId),
      qrFingerprint: clean(scan.qrFingerprint),
      existingScanId: clean(existing.scanId || existing.uniqueScanId || existing._id),
      partNumber: normalizePartNumber(scan.partNumber || existing.partNumber || existing.part),
      dealerCode: upper(scan.dealerCode || existing.dealerCode),
      auditId: clean(scan.auditId || existing.auditId),
      upiCode,
      binLocation: upper(scan.binLocation || scan.bin || existing.binLocation || existing.bin),
      scanType: upper(scan.scanType || scan.type || existing.scanType || existing.type),
      movementType: movementTypeValue(scan || existing),
      existingStatus,
      duplicateCount: duplicateCount + 1,
      lastDuplicateTime: duplicateTime,
      deviceId: clean(scan.deviceId || existing.deviceId),
      deviceName: clean(scan.deviceName || scan.source?.deviceName),
      userId: clean(scan.userId || existing.userId),
      userName: clean(scan.userName || scan.staffName || scan.loginId || scan.source?.userName),
      role: clean(scan.role || scan.source?.role).toLowerCase(),
      loginId: clean(scan.loginId || existing.loginId),
      rawScan: rawIdentity(scan) || clean(existing.rawScanString || existing.rawScan),
      rawBarcode: rawIdentity(scan) || clean(existing.rawBarcode),
      rawQR: rawIdentity(scan) || clean(existing.rawQR),
      rawUpi: rawIdentity(scan) || clean(existing.rawUpi),
      firstScannedBy: clean(existing.userName || existing.staffName || existing.loginId || existing.userId),
      firstScanTime: existing.timestamp || existing.createdAt,
      firstDeviceId: clean(existing.deviceId),
      firstDeviceName: clean(existing.deviceName),
      firstBin: upper(existing.binLocation || existing.bin),
      duplicateScannedBy: clean(scan.userName || scan.staffName || scan.loginId || scan.userId),
      duplicateScanTime: duplicateTime,
      duplicateDeviceId: clean(scan.deviceId),
      duplicateDeviceName: clean(scan.deviceName || scan.source?.deviceName),
      duplicateBin: upper(scan.binLocation || scan.bin),
      source: normalizeSource(scan.source?.source || scan.source?.scanSource || scan.source || existing.source, 'mobile'),
      reason,
      timestamp: duplicateTime
    });
  } catch (error) {
    logSync('duplicate log write failed', { message: error.message });
  }
}

function emitEnterpriseRealtime(io, scans = []) {
  if (!io) return;
  const publicScans = scans.map((scan) => inventory.publicScan ? inventory.publicScan(scan) : scan);
  publicScans.slice(-20).forEach((scan) => {
    io.emit('scan:saved', scan);
    io.emit('scan:new', scan);
  });
  // Keep scan acknowledgements lightweight. Dashboard and report aggregates
  // refresh on their own schedule or when the operator requests a refresh.
}

async function findManualPartBinDuplicate(scan = {}) {
  if (!isManualEntry(scan) || upper(scan.scanType) !== 'INWARD') return null;
  const dealerCode = upper(scan.dealerCode || '');
  const auditId = clean(scan.auditId || '');
  const partNumber = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part || '');
  const binLocation = upper(scan.binLocation || scan.bin || '');
  if (!dealerCode || !auditId || !partNumber || !binLocation) return null;

  const excludedIds = [scan.uniqueScanId, scan.scanId, scan.syncKey]
    .map((value) => clean(value))
    .filter(Boolean);
  const query = {
    dealerCode,
    auditId,
    scanType: 'INWARD',
    isDuplicate: { $ne: true },
    isDeleted: { $ne: true },
    deletedAt: null,
    syncStatus: { $ne: 'failed' },
    $and: [
      { $or: [{ normalizedPartNumber: partNumber }, { partNumber }, { part: partNumber }] },
      { $or: [{ binLocation }, { bin: binLocation }] }
    ]
  };
  if (excludedIds.length) {
    query.uniqueScanId = { $nin: excludedIds };
    query.scanId = { $nin: excludedIds };
  }
  const sort = { timestamp: 1, createdAt: 1 };
  const isEligibleDuplicate = row => Boolean(row)
    && !upiCodeValue(row)
    && require('../utils/stockQuantity').activeStockTransaction(row);
  // This policy needs only the first eligible duplicate. Fetch one ordered row
  // first so PostgreSQL can stop at LIMIT 1 instead of returning every matching
  // inventory row to Node. Keep the full legacy scan as a fallback when that
  // first row is inactive or has a tracked UPI, preserving the existing rule.
  const candidate = await Inventory.findOne(query).sort(sort).lean();
  if (isEligibleDuplicate(candidate)) return candidate;
  if (!candidate) return null;
  const rows = await Inventory.find(query).sort(sort).lean();
  return rows.find(isEligibleDuplicate) || null;
}

async function scanPolicyResult(scan = {}) {
  scan.globalUpiKey = scan.globalUpiKey || duplicatePolicy.globalUpiKey(scan);
  const activeFilter = duplicatePolicy.activeUpiDuplicateFilter(scan);
  const activeDuplicate = activeFilter ? await Inventory.findOne(activeFilter).sort({ timestamp: 1, createdAt: 1 }).lean() : null;
  if (activeDuplicate) {
    return {
      ok: false,
      status: 'duplicate',
      existing: activeDuplicate,
      upiDuplicate: true,
      reason: 'Duplicate QR/UPI already scanned',
      message: duplicatePolicy.duplicateUpiMessage(activeDuplicate)
    };
  }
  if (require('../utils/scanIdentity').legacyHeroBarcodeIdentity(scan)) {
    const legacyBarcodeDuplicate = await findLegacyHeroBarcodeDuplicate(scan);
    if (legacyBarcodeDuplicate) {
      return {
        ok: false,
        status: 'duplicate',
        existing: legacyBarcodeDuplicate,
        upiDuplicate: true,
        reason: 'Duplicate Hero barcode already scanned',
        message: 'This barcode is already scanned.'
      };
    }
  }
  if (scan.scanType === 'FITTED' && scan.barcodeIdentityKind !== 'SKU') {
    const duplicate = await Inventory.findOne(duplicateQuery(scan)).sort({ timestamp: 1, createdAt: 1 }).lean();
    if (duplicate) {
      const requestedQty = requestedQuantity(scan, 1);
      return {
        ok: false,
        status: 'duplicate',
        existing: duplicate,
        fittedDuplicate: true,
        requestedQty,
        existingQty: numericValue(duplicate.qty !== undefined ? duplicate.qty : duplicate.quantity, 0),
        partNumber: normalizePartNumber(duplicate.normalizedPartNumber || duplicate.partNumber || duplicate.part || scan.partNumber),
        reason: 'Fitted part already exists for this vehicle/job card',
        message: 'This fitted part already exists for this vehicle/job card. Add quantity?'
      };
    }
    return { ok: true };
  }
  scan.rawUpiHash = scan.rawUpiHash || duplicatePolicy.rawUpiHash(scan);
  const identityFilter = duplicatePolicy.identityDuplicateFilter(scan);
  const [manualDuplicate, identityDuplicate] = await Promise.all([
    scan._confirmedManualBinChoice ? Promise.resolve(null) : findManualPartBinDuplicate(scan),
    identityFilter ? Inventory.findOne(identityFilter).sort({ timestamp: 1, createdAt: 1 }).lean() : null
  ]);
  if (manualDuplicate) {
    const requestedQty = requestedQuantity(scan, 1);
    const payload = manualDuplicatePayload(manualDuplicate, requestedQty);
    return {
      ok: false,
      status: 'duplicate',
      existing: manualDuplicate,
      ...payload,
      reason: payload.message,
      message: payload.message
    };
  }
  if (identityDuplicate) {
    return { ok: false, status: 'duplicate', existing: identityDuplicate, reason: 'Duplicate exact scan request', message: 'Duplicate scan request already processed.' };
  }
  return { ok: true };
}

async function lockUpiIdentity(scan = {}) {
  const globalUpiKey = clean(scan.globalUpiKey);
  if (!globalUpiKey) return;
  await getPrismaClient().$queryRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`daksh-upi:${globalUpiKey}`}, 0)) IS NULL AS locked
  `;
}

async function findLegacyHeroBarcodeDuplicate(scan = {}) {
  const identity = require('../utils/scanIdentity').legacyHeroBarcodeIdentity(scan);
  const partNumber = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part);
  if (!identity || !partNumber || upper(scan.scanType || scan.type) !== 'INWARD') return null;
  const escapedIdentity = identity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const duplicateIdentityTerms = scan.qrFingerprint ? [{ qrFingerprint: scan.qrFingerprint }] : [];
  for (const field of ['rawScan', 'rawScanString', 'rawDecodedValue', 'rawBarcode', 'rawQR', 'rawUpi']) {
    duplicateIdentityTerms.push({ [field]: { $regex: `^${escapedIdentity}$`, $options: 'i' } });
  }
  const duplicate = await Inventory.findOne({
    dealerCode: upper(scan.dealerCode),
    auditId: clean(scan.auditId),
    isDuplicate: { $ne: true },
    isDeleted: { $ne: true },
    deletedAt: null,
    syncStatus: { $nin: ['duplicate', 'rejected', 'failed', 'deleted'] },
    scanStatus: { $in: acceptedStatuses() },
    $and: [
      { $or: [{ scanType: 'INWARD' }, { type: 'INWARD' }, { movementType: 'INWARD' }] },
      { $or: [{ normalizedPartNumber: partNumber }, { partNumber }, { part: partNumber }] },
      { $or: duplicateIdentityTerms }
    ]
  }).sort({ timestamp: 1, createdAt: 1 }).lean();
  return duplicate && require('../utils/scanIdentity').legacyHeroBarcodeIdentity(duplicate) === identity
    ? duplicate
    : null;
}

function applyMasterDefaultScanQuantity(scan = {}, validation = {}) {
  if (scan.source?.useMasterDefaultQuantity !== true
    || scan.barcodeIdentityKind !== 'SKU'
    || scan.parsed?.quantityProvided === true) return scan.quantity;
  const master = validation.master || {};
  const price = validation.price || {};
  scan.quantity = defaultQuantityFromMoq(
    master.moq ?? price.moq ?? price.masterRecord?.moq ?? price.sourceRecord?.moq
  );
  return scan.quantity;
}

async function saveNormalizedScan(scan, req, options = {}) {
  return runScanTask(() => saveNormalizedScanCore(scan, req, options), {
    priority: options.priority === 'batch' ? 'batch' : 'interactive'
  });
}

async function saveNormalizedScanCore(scan, req, options = {}) {
  // The server and authenticated session own transaction identity and time.
  // Preserve client time separately for offline diagnostics.
  scan.serverReceivedAt = new Date();
  const perfEnabled = process.env.SCAN_PERF_LOGS === 'true';
  const perfStart = performance.now();
  let perfLast = perfStart;
  const perfStages = {};
  const markPerf = (stage) => {
    if (!perfEnabled) return;
    const now = performance.now();
    perfStages[stage] = Math.round(now - perfLast);
    perfLast = now;
  };
  const logPerf = (status) => {
    if (perfEnabled) console.info('[SCAN_PERF]', JSON.stringify({
      scanRequestId: clean(req.scanRequestId),
      totalMs: Math.round(performance.now() - perfStart),
      stagesMs: perfStages,
      outcome: status === 'synced' ? 'SUCCESS' : status === 'duplicate' ? 'DUPLICATE' : 'FAILED'
    }));
  };
  if (scan.barcodeError) {
    logSync('scan rejected', {
      reason: scan.barcodeError,
      partNumber: scan.partNumber,
      encodedQuantityProvided: Boolean(scan.parsed?.quantityProvided),
      scanId: scan.uniqueScanId
    });
    return { status: 'failed', httpStatus: 400, scan, error: scan.barcodeError };
  }
  logSync('server scan received', {
    deviceId: scan.deviceId,
    extractedPartNumber: scan.partNumber,
    partNumber: scan.partNumber,
    dealerCode: scan.dealerCode,
    encodedQuantity: scan.parsed?.quantityProvided ? scan.parsed.qty : null,
    clientQuantity: scan.source?.quantity ?? scan.source?.qty ?? null,
    resolvedQuantity: scan.quantity,
    quantitySource: scan.quantitySource,
    syncKey: scan.syncKey,
    scanId: scan.uniqueScanId
  });
  const requestedDealerCode = upper(scan.dealerCode || req.body?.dealerCode || req.query?.dealerCode);
  const authenticatedDealerCode = upper(req.activeDealerId || '');
  if (req.user && authenticatedDealerCode && requestedDealerCode && requestedDealerCode !== authenticatedDealerCode) {
    return { status: 'failed', httpStatus: 403, scan, error: 'FORBIDDEN: dealer does not match authenticated user context' };
  }
  if (req.user && !authenticatedDealerCode && !auth.canSeeAllDealers(req.user)) {
    return { status: 'failed', httpStatus: 403, scan, error: 'FORBIDDEN: authenticated dealer context is missing' };
  }
  const activeAudit = await activeAuditForDealer(requestedDealerCode);
  markPerf('activeAudit');
  if (!activeAudit) {
    logSync('scan rejected', { reason: 'No active audit', requestedDealerCode, deviceId: scan.deviceId, scanId: scan.uniqueScanId });
    return { status: 'failed', scan, error: noActiveAuditMessage(requestedDealerCode) };
  }
  const submittedAuditId = clean(scan.auditId || req.body?.auditId || req.body?.auditSessionId);
  const activeAuditId = clean(activeAudit.auditId || activeAudit._id);
  if (submittedAuditId && submittedAuditId !== activeAuditId) {
    return { status: 'failed', httpStatus: 409, scan, error: 'Scan audit does not match the active audit for this dealer.' };
  }
  applyActiveAudit(scan, activeAudit);
  const transportCode = require('../utils/scanParser').parseScannedCode(scan.rawScanString, scan.source?.barcodeFormat);
  if (scan.source?.cameraDecoded === true || (!isManualEntry(scan) && scan.rawScanString && transportCode.success)) {
    const rawValue = scan.source.rawDecodedValue ?? scan.source.rawScanString ?? scan.rawScanString;
    const decoded = await require('../services/ScannedCodeService').resolveScannedCode(rawValue, scan.source.barcodeFormat, scan.dealerCode);
    const ledgerIdentity = ['OUTWARD', 'FITTED'].includes(scan.scanType) && decoded.type === 'DIRECT_BARCODE';
    if (!decoded.success && !ledgerIdentity) {
      // A previously saved standalone UPI is not a Part Master SKU. Report its
      // duplicate before falling back to the unknown-part validation error.
      if (scan.scanType === 'INWARD' && decoded.type === 'DIRECT_BARCODE') {
        const token = upper(decoded.normalizedValue);
        const filter = duplicatePolicy.activeUpiDuplicateFilter({ ...scan, partNumber: '', normalizedPartNumber: '',
          upiId: token, upiNo: token, upiCode: token, globalUpiKey: '', barcodeIdentityKind: 'UNIQUE_UPI' });
        const candidates = filter ? await Inventory.find(filter).lean() : [];
        const existing = candidates.find(row => duplicatePolicy.uniqueUpiIdentityToken(row) === token);
        if (existing) {
          await logDuplicateScan(scan, existing, 'Duplicate unique UPI');
          return duplicateResult({ status: 'duplicate', existing, upiDuplicate: true,
            reason: 'Duplicate unique UPI', message: duplicatePolicy.duplicateUpiMessage(existing) }, scan);
        }
      }
      scan.parsedCode = { ...decoded, price: undefined };
      return { status: 'failed', httpStatus: 422, scan, error: decoded.message,
        message: decoded.message, rawValue: decoded.rawValue, extractedPartNumber: decoded.partNumber || '',
        reason: decoded.reason, failureReason: decoded.failureReason || decoded.message };
    }
    scan.partNumber = decoded.partNumber;
    scan.normalizedPartNumber = normalizePartNumber(decoded.partNumber);
    scan.part = decoded.partNumber;
    scan.parsedCode = { ...decoded, price: undefined };
    scan.barcodeIdentityKind = decoded.success ? decoded.identityKind : 'UNIQUE_UPI';
    if (decoded.success) require('../services/BarcodeDecoderService').applyDecodedBarcode(scan, decoded);
    scan.upiId = decoded.upi || '';
    scan.upiNo = decoded.upi || '';
    if (scan.barcodeIdentityKind === 'SKU') {
      scan.upiCode = '';
      scan.qrFingerprint = scan.rawUpiHash = scan.globalUpiKey = '';
    }
    scan.rawScanString = decoded.rawBarcode;
    scan._cameraPrice = decoded.price;
    if (process.env.SCAN_DEBUG_LOGS === 'true') console.debug('[SCAN_DECODE]', JSON.stringify({ rawValue, ...scan.parsedCode }));
  }
  // A request may have committed successfully even if the response never
  // reached the scanner. A retry with the same transaction ID must return the
  // saved record as an acknowledgement, without applying stock movement again.
  const transactionId = clean(scan.uniqueScanId || scan.scanId);
  if (transactionId) {
    const existingTransaction = await Inventory.findOne(scanIdentityScope({
      $or: [{ uniqueScanId: transactionId }, { scanId: transactionId }]
    }, scan)).lean();
    if (existingTransaction) {
      return { status: 'synced', scan: existingTransaction, error: '', alreadyApplied: true };
    }
  }
  // Manual part-only deductions are SKU movements too.  They must use the
  // same non-UPI stock resolver as a scanned SKU; otherwise a manual form can
  // accidentally consume a unit that was inwarded with an individual UPI.
  const skuMovement = !upiCodeValue(scan) && ['OUTWARD', 'FITTED', 'DAMAGE'].includes(scan.scanType)
    && (scan.barcodeIdentityKind === 'SKU' || isManualEntry(scan));
  if (skuMovement && scan.scanType === 'OUTWARD' && isManualEntry(scan)) {
    scan.allowTrackedBinManualOutward = true;
  }
  if (skuMovement) {
    const binError = await require('../services/SkuStockService').prepareSkuSourceLocation(scan);
    if (binError) return { ...binError, scan };
  }
  const upiLocationError = skuMovement ? null : await prepareUpiSourceLocation(scan, options);
  markPerf('upiLocation');
  if (upiLocationError) return { status: 'failed', scan, error: upiLocationError };
  markPerf('binOwnership');
  const validationPromise = scan.scanType === 'VERIFICATION'
    ? Promise.resolve(null)
    : scan._cameraPrice ? Promise.resolve({ valid: true, master: scan._cameraPrice.masterRecord || scan._cameraPrice, price: scan._cameraPrice }) : masterValidation.validatePartAgainstMaster({
      partNumber: scan.normalizedPartNumber || scan.partNumber,
      dealerCode: scan.dealerCode,
      rawScannedValue: scan.rawScanString,
      logger: console
    });
  const [userContext, validation] = await Promise.all([
    resolveScanUserContext(req, scan),
    validationPromise
  ]);
  applyMasterDefaultScanQuantity(scan, validation);
  applyUserContext(scan, userContext);
  markPerf('userContextAndPartMaster');
  const trustedUser = req.user || {};
  if (trustedUser.id || trustedUser._id) {
    scan.userId = clean(trustedUser.id || trustedUser._id);
    scan.loginId = clean(trustedUser.username || trustedUser.email).toLowerCase();
    scan.userName = clean(trustedUser.name || trustedUser.username);
    scan.staffName = scan.userName;
    scan.createdBy = scan.userId;
    scan.createdByUsername = scan.loginId;
    scan.createdByName = scan.userName;
    scan.createdByRole = auth.normalizeRole(trustedUser.role);
    scan.role = scan.createdByRole;
  }
  if (scan.scanType === 'VERIFICATION') {
    const result = await inventory.verifyPartOnly({
      rawScan: scan.rawScanString,
      partNumber: scan.partNumber,
      dealerCode: scan.dealerCode,
      auditId: scan.auditId
    });
    return { status: 'verification', scan: result, error: result.message };
  }
  const master = validation.master;
  
  if (!scan.dealerCode && master && master.dealerCode) {
    scan.dealerCode = master.dealerCode;
    scan.syncKey = inventory.buildSyncKey({
      dealerCode: scan.dealerCode,
      upiId: scan.upiId,
      partNumber: scan.partNumber,
      scanType: scan.scanType,
      timestamp: scan.timestamp
    });
  }

  const manualEntry = isManualEntry(scan);
  const [dealer, masterPrice] = await Promise.all([
    scan.dealerCode ? Dealer.findOne({ dealerCode: scan.dealerCode }).lean() : null,
    master ? getMasterPrice(scan.partNumber, scan.dealerCode, master, scan.auditId, validation.price) : null
  ]);
  markPerf('dealerAndPricing');
  const barcodePrice = zeroMasterBarcodePrice(scan, validation);
  let valueFields = valuationFields({
    masterPrice: barcodePrice === null ? masterPrice : { ...validation.price, mrp: Number(validation.price.mrp) > 0 ? Number(validation.price.mrp) : barcodePrice, dlc: barcodePrice },
    master, qty: scan.quantity || 1
  });

  const errors = [];
  if (!scan.partNumber) errors.push('Part number missing');
  if (scan.partNumber && !isValidPartNumber(scan.partNumber)) errors.push('Invalid part number format');
  if (!master) errors.push(INVALID_PART_MESSAGE);
  if (['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE'].includes(scan.scanType)
    && !scan.binLocation
    && !(upiCodeValue(scan) && ['OUTWARD', 'FITTED'].includes(scan.scanType) && scan._upiSourceLocationType === 'WORKSHOP')) {
    errors.push(BIN_REQUIRED_MESSAGE);
  }
  if (scan.scanType === 'FITTED') {
    inventory.prepareFittedScan(scan, scan.quantity || 1);
    if (!scan.regdNo || !scan.jobCardNo) errors.push('Regd No and Job Card No are required for fitted parts.');
  }
  if (!scan.dealerCode) errors.push('Dealer code missing');
  if (!VALID_TYPES.includes(scan.scanType)) errors.push('Invalid scan type');
  if (!scan.syncKey) errors.push('Sync key missing');
  if (master && masterPriceMissing(masterPrice) && barcodePrice === null) errors.push(MISSING_PART_MASTER_PRICE_MESSAGE);
  if (!master && manualEntry) {
    scan.manualMasterMissing = true;
  }
  const role = scanRole(req, scan);
  const roleError = roleScanError(role, scan.scanType) || scanPermissionError(req.user, scan.scanType);
  if (roleError) errors.push(roleError);
  logSync('validation result', {
    deviceId: scan.deviceId,
    scanId: scan.uniqueScanId,
    valid: errors.length === 0,
    masterMatch: Boolean(master),
    errors,
    requiredFields: {
      partNumber: Boolean(scan.partNumber),
      dealerCode: Boolean(scan.dealerCode),
      scanType: scan.scanType,
      qty: scan.quantity,
      rawScanString: Boolean(scan.rawScanString)
    }
  });
  if (errors.length) {
    if (!master && (scan.rawScanString || scan.rawScan || scan.rawUpi || scan.upiId || scan.partNumber)) {
      await logMasterValidationFailure(scan, INVALID_PART_MESSAGE);
      await masterValidation.rejectNotInMasterScan({
        ...scan,
        rawScannedValue: scan.rawScanString || scan.rawScan || scan.rawUpi || scan.upiId || '',
        extractedPartNumber: scan.partNumber,
        originalScanId: scan.uniqueScanId,
        source: normalizeSource(scan.source?.source || scan.source?.scanSource || scan.source, 'mobile'),
        sourceRoute: req.originalUrl,
        defaultScanMode: 'Mobile'
      }, console);
    }
    logSync('scan validation failed', { deviceId: scan.deviceId, scanId: scan.uniqueScanId, errors });
    return { status: 'failed', scan, error: errors.join(', ') };
  }

  // A mobile inward scan intentionally uses the bin selected by the operator.
  // Create that dealer-scoped location on first use so queued QR scans can
  // sync after reconnecting instead of remaining permanently failed.
  if (['OUTWARD', 'FITTED'].includes(scan.scanType) && !skuMovement) {
    const detected = await autoDetectOutwardBin(scan);
    if (!detected || (!detected.binLocation && detected.sourceLocationType !== 'WORKSHOP')) {
      logSync('outward auto bin failed', { deviceId: scan.deviceId, scanId: scan.uniqueScanId, partNumber: scan.partNumber });
      return { status: 'failed', scan, error: scan.scanType === 'OUTWARD' ? OUTWARD_SCANNED_STOCK_REQUIRED_MESSAGE : (upiCodeValue(scan) ? UPI_LOCATION_REQUIRED_MESSAGE : NO_OUTWARD_STOCK_MESSAGE) };
    }
    scan.binLocation = detected.binLocation;
    scan._upiSourceLocationType = detected.sourceLocationType || 'BIN';
    scan.autoDetectedBin = Boolean(upiCodeValue(scan));
    scan.binSelectionMode = upiCodeValue(scan) ? 'AUTO_UPI' : 'MANUAL';
    scan.stockDeductedFromBin = detected.binLocation;
  } else if (['INWARD', 'DAMAGE'].includes(scan.scanType) && !skuMovement) {
    scan.binSelectionMode = 'MANUAL';
    scan.autoDetectedBin = false;
    scan.stockDeductedFromBin = '';
  }

  const reuseManualBinPrompt = shouldReuseManualBinPrompt(scan, manualEntry);
  if (reuseManualBinPrompt) markPerf('beforeManualBinWarning');
  const manualBinPrompt = reuseManualBinPrompt
    ? await smartBinWarningForScan(scan) : null;
  if (reuseManualBinPrompt) markPerf('manualBinWarning');
  if (manualBinPrompt) {
    const action = smartBinDecisionAction(scan);
    if (!smartBinDecisionUsesExisting(action) && !smartBinDecisionAllowsNewLocation(action)) return manualBinPrompt;
    if (smartBinDecisionUsesExisting(action)) {
      const suggestion = manualBinPrompt.smartBinSuggestion || manualBinPrompt;
      const selected = upper(scan.smartBinSelectedBin || suggestion.suggestedBin);
      if (!suggestion.existingBins.some(bin => upper(bin.binLocation) === selected)) {
        return { status: 'failed', httpStatus: 422, scan, error: 'Choose one of the existing bins shown in the prompt.' };
      }
      const bin = await Bin.findOne({ dealerCode: scan.dealerCode, binCode: selected, active: { $ne: false } }).lean();
      if (!bin) return { status: 'failed', httpStatus: 422, scan, error: 'The selected existing bin is inactive or unavailable.' };
    }
    applySmartBinDecision(scan, manualBinPrompt.smartBinSuggestion || manualBinPrompt, action);
    scan._confirmedManualBinChoice = true;
  }
  scan.qrFingerprint = manualEntry && !duplicatePolicy.uniqueUpiIdentityToken(scan) ? '' : makeQrFingerprint(scan);
  if (scan.scanType === 'FITTED') scan.qrFingerprint = '';
  if (scan.scanType === 'OUTWARD' && scan.qrFingerprint) scan.qrFingerprint = `OUTWARD:${scan.qrFingerprint}`;
  scan.rawUpiHash = duplicatePolicy.rawUpiHash(scan);
  let storedUpiToken = scan.upiNo || scan.upiId;
  scan.globalUpiKey = duplicatePolicy.globalUpiKey(scan);
  const preSmartBinPolicy = await scanPolicyResult(scan);
  markPerf('firstDuplicatePolicy');
  if (!preSmartBinPolicy.ok) {
    const confirmedUpdate = await confirmedDuplicateUpdate(preSmartBinPolicy, scan, req);
    if (confirmedUpdate) return confirmedUpdate;
    if (preSmartBinPolicy.existing) await logDuplicateScan(scan, preSmartBinPolicy.existing, preSmartBinPolicy.reason);
    logSync('scan policy blocked', { status: preSmartBinPolicy.status, reason: preSmartBinPolicy.reason, deviceId: scan.deviceId, scanId: scan.uniqueScanId, existingId: preSmartBinPolicy.existing && preSmartBinPolicy.existing._id });
    return duplicateResult(preSmartBinPolicy, scan);
  }
  if (scan.scanType === 'OUTWARD' && scan._upiSourceLocationType === 'WORKSHOP' && scan._upiSourceRow) {
    const now = new Date();
    const fittedRow = scan._upiSourceRow;
    const updatedFitted = await Inventory.findOneAndUpdate({
      _id: fittedRow._id,
      scanType: 'FITTED',
      status: 'FITTED_PENDING',
      isDeleted: { $ne: true }
    }, {
      $set: {
        status: 'BILLED',
        fittedStatus: 'BILLED',
        fittedStatusUpdatedAt: now,
        fittedStatusUpdatedBy: scanUserName(req, scan),
        fittedStatusReason: 'UPI scanned as OUTWARD from workshop',
        upiStatus: 'OUTWARD',
        currentLocationType: 'OUTWARD',
        currentBin: '',
        outwardedAt: now,
        outwardScanId: scan.uniqueScanId,
        movementHistory: [
          ...(Array.isArray(fittedRow.movementHistory) ? fittedRow.movementHistory : []),
          {
            movementType: 'OUTWARD',
            sourceLocationType: 'WORKSHOP',
            currentLocationType: 'OUTWARD',
            scanId: scan.uniqueScanId,
            dealerCode: scan.dealerCode,
            auditId: scan.auditId,
            movedAt: now,
            movedBy: scanUserName(req, scan)
          }
        ]
      }
    }, { new: true }).lean();
    if (!updatedFitted) {
      return { status: 'failed', scan, error: UPI_ALREADY_OUTWARD_MESSAGE };
    }
    invalidateScanCaches(updatedFitted);
    await emitEnterpriseRealtime(req.io || req.app.get('io'), [updatedFitted]);
    return { status: 'synced', scan: updatedFitted, error: '', updated: true };
  }
  // A manual inward confirmation above already loaded and validated its
  // suggestion. Do not repeat that lookup and policy work on the retry.
  let smartBinState = null;
  if (!scan._confirmedManualBinChoice && !skuMovement && !(upiCodeValue(scan) && ['OUTWARD', 'FITTED'].includes(scan.scanType))) {
    if (reuseManualBinPrompt) {
      smartBinState = manualBinPrompt;
    } else {
      markPerf('beforeSmartBinWarning');
      smartBinState = await smartBinWarningForScan(scan);
      markPerf('smartBinWarning');
    }
  }
  if (smartBinState) {
    // If the client has already made a decision, apply it and proceed.
    // Otherwise, return the warning to the client to prompt the user.
    const smartBinDecision = smartBinDecisionAction(scan);
    if (!smartBinDecisionUsesExisting(smartBinDecision) && !smartBinDecisionAllowsNewLocation(smartBinDecision)) {
      return smartBinState;
    }
    // If decision is present, apply it to the scan object and continue processing.
    const decision = applySmartBinDecision(scan, smartBinState.smartBinSuggestion || smartBinState, scan.smartBinDecision || '');
    if (!smartBinDecisionUsesExisting(decision.action) && !smartBinDecisionAllowsNewLocation(decision.action)) {
      return smartBinState;
    }
    scan.qrFingerprint = manualEntry && !duplicatePolicy.uniqueUpiIdentityToken(scan) ? '' : makeQrFingerprint(scan);
    if (scan.scanType === 'FITTED') scan.qrFingerprint = '';
    if (scan.scanType === 'OUTWARD' && scan.qrFingerprint) scan.qrFingerprint = `OUTWARD:${scan.qrFingerprint}`;
    scan.rawUpiHash = duplicatePolicy.rawUpiHash(scan);
    scan.globalUpiKey = duplicatePolicy.globalUpiKey(scan);
  }
  storedUpiToken = scan.upiNo || scan.upiId;
  // The first policy check is still valid when the smart-bin lookup makes no
  // suggestion. Only re-run it when applying a smart-bin decision changed the
  // scan's bin or cross-bin allowance.
  const policy = smartBinState ? await scanPolicyResult(scan) : preSmartBinPolicy;
  markPerf('finalDuplicatePolicy');
  if (!policy.ok) {
    const confirmedUpdate = await confirmedDuplicateUpdate(policy, scan, req);
    if (confirmedUpdate) return confirmedUpdate;
    if (policy.existing) await logDuplicateScan(scan, policy.existing, policy.reason);
    logSync('scan policy blocked', { status: policy.status, reason: policy.reason, deviceId: scan.deviceId, scanId: scan.uniqueScanId, existingId: policy.existing && policy.existing._id });
    return duplicateResult(policy, scan);
  }

  if (barcodePrice !== null) {
    const savedPrice = await fillZeroMasterPriceFromBarcode(scan, validation, req);
    if (!savedPrice || masterPriceMissing(savedPrice)) {
      return { status: 'failed', scan, error: MISSING_PART_MASTER_PRICE_MESSAGE };
    }
    valueFields = valuationFields({ masterPrice: savedPrice, master, qty: scan.quantity || 1 });
  }

  const warnings = [];
  if (!master) warnings.push(INVALID_PART_MESSAGE);
  if (master && !master.activeStatus) warnings.push('Inactive part');
  const finalQty = Number(scan.quantity || 1);
  const finalBin = scan.binLocation;
  const finalDlc = Number(valueFields.dlc || 0);

  // Ensure final saved scan time is server time (serverReceivedAt)
  const finalSavedTime = scan.serverReceivedAt instanceof Date && !Number.isNaN(scan.serverReceivedAt.getTime()) ? scan.serverReceivedAt : new Date();
  scan._serverTransactionTracking = require('../utils/transactionTracking').transactionTracking({ ...scan,
    transactionUserId: req.user?.id || req.user?._id || scan.userId,
    transactionUserName: req.user?.name || req.user?.username || scan.userName,
    transactionTimestamp: finalSavedTime,
    scanSourceStamp: require('../utils/transactionTracking').scanSourceStamp(scan)
  });
  // compute mobile time and skew for diagnostics
  const mobileTime = validDate(mobileTimestamp(scan)) || null;
  const skewMs = mobileTime ? Math.abs(finalSavedTime.getTime() - mobileTime.getTime()) : 0;
  // Log detailed debug info per-scan
  try {
    const batchId = scan.syncBatchId || (req && req.body && req.body.syncBatchId) || '';
    const tz = scan.serverTimeZone || (Intl && Intl.DateTimeFormat && Intl.DateTimeFormat().resolvedOptions().timeZone) || 'UTC';
    logSync('sync debug', {
      batchId,
      dealerCode: scan.dealerCode,
      userId: scan.userId || scan.loginId || '',
      serverTime: finalSavedTime.toISOString(),
      mobileTime: mobileTime ? mobileTime.toISOString() : '',
      receivedScanTime: scan.timestamp instanceof Date && !Number.isNaN(scan.timestamp.getTime()) ? scan.timestamp.toISOString() : '',
      savedScanTime: finalSavedTime.toISOString(),
      timeZone: tz,
      syncKey: scan.syncKey || '',
      qrFingerprint: scan.qrFingerprint || '',
      skewMs
    });

  } catch (e) {}

  let doc;
  const transactionStartedAt = performance.now();
  try {
    doc = await withDatabaseTransaction(async () => {
      if (scan.scanType === 'INWARD' && scan.binLocation) {
        const binCode = upper(scan.binLocation);
        try {
          await ensureActiveDealerBin(scan.dealerCode, binCode, {
            // A bin can be created only when the operator explicitly enters a
            // manual inward scan. Camera/automatic scans must use Bin Master.
            createForInward: manualEntry,
            reactivateForInward: true
          });
        } catch (error) {
          logSync('inward bin registration failed', {
            dealerCode: scan.dealerCode, binCode, scanId: scan.uniqueScanId,
            error: error.message, code: error.code || ''
          });
          error.status = error.status || 422;
          throw error;
        }
      }
      if (scan.barcodeIdentityKind === 'SKU' || manualEntry) {
        const lockKey = manualEntry ? `daksh-manual-request:${scan.dealerCode}:${scan.auditId}:${scan.uniqueScanId}`
          : `daksh-sku:${scan.dealerCode}:${scan.auditId}:${scan.partNumber}`;
        const requestLockStartedAt = performance.now();
        await getPrismaClient().$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0)) IS NULL AS locked`;
        if (perfEnabled) console.info('[SCAN_LOCK_TIMING]', JSON.stringify({ scanRequestId: clean(req.scanRequestId), lock: 'request_id', waitMs: Math.round(performance.now() - requestLockStartedAt) }));
        const replay = await Inventory.findOne(scanIdentityScope({ uniqueScanId: scan.uniqueScanId }, scan)).lean();
        if (replay) {
          const error = new Error('Scan request already committed');
          error.code = 'SCAN_REQUEST_REPLAY';
          error.existing = replay;
          throw error;
        }
        if (manualEntry && scan.scanType === 'INWARD' && !scan._confirmedManualBinChoice) {
          const duplicateKey = `daksh-manual-part-bin:${scan.dealerCode}:${scan.auditId}:${normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part)}:${upper(scan.binLocation || scan.bin)}`;
          const duplicateLockStartedAt = performance.now();
          await getPrismaClient().$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${duplicateKey}, 0)) IS NULL AS locked`;
          if (perfEnabled) console.info('[SCAN_LOCK_TIMING]', JSON.stringify({ scanRequestId: clean(req.scanRequestId), lock: 'manual_part_bin', waitMs: Math.round(performance.now() - duplicateLockStartedAt) }));
          const existingManual = await findManualPartBinDuplicate(scan);
          if (existingManual) {
            const error = new Error('Manual part already exists in this bin.');
            error.code = 'DUPLICATE_MANUAL_PART_BIN';
            error.existing = existingManual;
            throw error;
          }
        }
        const legacyBarcodeDuplicate = await findLegacyHeroBarcodeDuplicate(scan);
        if (legacyBarcodeDuplicate) {
          const error = new Error('This barcode is already scanned.');
          error.code = 'DUPLICATE_UPI_SCAN';
          error.existing = legacyBarcodeDuplicate;
          throw error;
        }
        if (skuMovement) {
          const sourceError = await require('../services/SkuStockService').prepareSkuSourceLocation(scan);
          if (sourceError || scan.binLocation !== finalBin) {
            const error = new Error(sourceError?.error || 'The selected SKU source bin changed. Rescan the item.');
            error.code = 'UPI_LOCATION_CHANGED';
            throw error;
          }
        }
      }
      await lockUpiIdentity(scan);
      if (['OUTWARD', 'FITTED', 'DAMAGE'].includes(scan.scanType) && upiCodeValue(scan)) {
        const locationError = await prepareUpiSourceLocation(scan, options);
        if (locationError || scan.binLocation !== finalBin) {
          const error = new Error(locationError || UPI_LOCATION_REQUIRED_MESSAGE);
          error.code = 'UPI_LOCATION_CHANGED';
          throw error;
        }
        const stock = await inventory.availableInwardStock({ dealerCode: scan.dealerCode, auditId: scan.auditId, partNumber: scan.partNumber, binLocation: finalBin });
        if (Number(stock.bins.find((bin) => upper(bin.binLocation) === upper(finalBin))?.availableQty || 0) < finalQty) {
          const error = new Error(OUTWARD_SCANNED_STOCK_REQUIRED_MESSAGE);
          error.code = 'UPI_LOCATION_CHANGED';
          throw error;
        }
      }
      if (['OUTWARD', 'FITTED', 'DAMAGE'].includes(scan.scanType) && !upiCodeValue(scan)) {
        const stock = await inventory.availableInwardStock({ dealerCode: scan.dealerCode, auditId: scan.auditId, partNumber: scan.partNumber });
        if (Number(stock.bins.find(bin => upper(bin.binLocation) === upper(finalBin))?.availableQty || 0) < finalQty) {
          const error = new Error('Insufficient available stock in the selected source bin.');
          error.code = 'UPI_LOCATION_CHANGED';
          throw error;
        }
      }
      const activeUpiFilter = duplicatePolicy.activeUpiDuplicateFilter(scan);
      const concurrentUpiDuplicate = activeUpiFilter
        ? await Inventory.findOne(activeUpiFilter).sort({ timestamp: 1, createdAt: 1 }).lean()
        : null;
      if (concurrentUpiDuplicate) {
        const error = new Error(duplicatePolicy.duplicateUpiMessage(concurrentUpiDuplicate));
        error.code = 'DUPLICATE_UPI_SCAN';
        error.existing = concurrentUpiDuplicate;
        throw error;
      }
      if (upiCodeValue(scan) && ['OUTWARD', 'FITTED', 'DAMAGE'].includes(scan.scanType) && scan._upiSourceRow) {
        const currentBin = upper(scan._upiCurrentLocation?.binLocation || '');
        const nextStatus = scan.scanType;
        const claimed = await Inventory.findOneAndUpdate({
          _id: scan._upiSourceRow._id,
          isDeleted: { $ne: true },
          $and: [
            { $or: [{ upiStatus: 'AVAILABLE' }, { upiStatus: '' }, { upiStatus: null }] },
            { $or: [{ currentLocationType: 'BIN' }, { currentLocationType: '' }, { currentLocationType: null }] },
            { $or: [{ currentBin }, { binLocation: currentBin }, { bin: currentBin }] }
          ]
        }, {
          $set: {
            upiStatus: nextStatus,
            currentLocationType: scan.scanType === 'FITTED' ? 'WORKSHOP' : scan.scanType,
            currentBin: '',
            locationUpdatedAt: new Date(),
            locationUpdatedByScanId: scan.uniqueScanId
          }
        }, { new: true }).lean();
        if (!claimed) {
          const error = new Error(UPI_LOCATION_REQUIRED_MESSAGE);
          error.code = 'UPI_LOCATION_CHANGED';
          throw error;
        }
      }
      return Inventory.create({
    uniqueScanId: scan.uniqueScanId,
    scanId: scan.uniqueScanId,
    qrFingerprint: scan.qrFingerprint,
    rawUpiHash: scan.rawUpiHash,
    globalUpiKey: scan.globalUpiKey,
    barcodeIdentityKind: scan.barcodeIdentityKind,
    barcodeType: scan.parsedCode?.barcodeType,
    part: scan.partNumber,
    partNumber: scan.partNumber,
    normalizedPartNumber: scan.normalizedPartNumber || scan.partNumber,
    partName: master && master.partName ? master.partName : scan.partName,
    partDescription: master ? (master.partDescription || master.partName || '') : scan.partDescription || scan.partName,
    model: master && master.model ? master.model : clean(scan.source.model),
    year: master && (master.manufacturingYear || master.year) ? (master.manufacturingYear || master.year) : clean(scan.source.manufacturingYear || scan.source.year),
    manufacturingYear: master && (master.manufacturingYear || master.year) ? (master.manufacturingYear || master.year) : clean(scan.source.manufacturingYear || scan.source.year),
    category: resolveCategoryFromMaster(master || { productCategory: scan.source.productCategory || scan.source.category || '' }),
    productCategory: resolveCategoryFromMaster(master || { productCategory: scan.source.productCategory || scan.source.category || '' }),
    productGroup: master ? master.productGroup || '' : clean(scan.source.productGroup).toUpperCase(),
    partSubGroup: master ? master.partSubGroup || '' : clean(scan.source.partSubGroup || scan.source.productSubGroup).toUpperCase(),
    qty: finalQty,
    quantity: finalQty,
    scanEventCount: 1,
    encodedQuantity: scan.encodedQuantity ?? (scan.parsed?.quantityProvided ? scan.parsed.qty : null),
    transactionQuantity: finalQty,
    barcodeMRP: scan.barcodeMRP ?? null,
    pricingRule: 'PART_MASTER_MRP_DLC',
    barcodePriceMismatch: scan.barcodeMRP != null && Number(valueFields.mrp) !== scan.barcodeMRP,
    mrp: valueFields.mrp,
    scanMRP: valueFields.scanMRP,
    manualMRP: valueFields.manualMRP,
    valuationMRP: valueFields.valuationMRP,
    valuationSource: valueFields.valuationSource,
    finalInventoryValue: valueFields.finalInventoryValue,
    finalMRP: Number(valueFields.valuationMRP || 0),
    defaultMRP: valueFields.defaultMRP,
    currentCatalogueMRP: valueFields.currentCatalogueMRP,
    mrpStatus: valueFields.mrpStatus,
    mrpPendingUpdatedAt: valueFields.mrpPendingUpdatedAt,
    priceHistoryId: valueFields.priceHistoryId,
    pricePeriodFrom: valueFields.pricePeriodFrom,
    pricePeriodTo: valueFields.pricePeriodTo,
    pricePeriodMatched: valueFields.pricePeriodMatched,
    pricePeriodStatus: valueFields.pricePeriodStatus,
    dlc: finalDlc,
    inwardQuantitySnapshot: scan.scanType === 'INWARD' ? finalQty : null,
    inwardDlcSnapshot: scan.scanType === 'INWARD' ? finalDlc : null,
    inwardLedgerRecordedAt: scan.scanType === 'INWARD' ? finalSavedTime : null,
    inwardLedgerTransactionRef: scan.scanType === 'INWARD' ? scan.uniqueScanId : '',
    bin: finalBin,
    binLocation: finalBin,
    autoDetectedBin: Boolean(scan.autoDetectedBin),
    binSelectionMode: scan.binSelectionMode || 'MANUAL',
    regdNo: scan.regdNo || '',
    jobCardNo: scan.jobCardNo || '',
    isFitted: scan.scanType === 'FITTED',
    fittedQty: scan.scanType === 'FITTED' ? finalQty : 0,
    fittedLocation: scan.scanType === 'FITTED' ? 'VEHICLE' : '',
    status: scan.scanType === 'FITTED' ? 'FITTED_PENDING' : '',
    stockDeductedFromBin: scan.stockDeductedFromBin || (['OUTWARD', 'FITTED'].includes(scan.scanType) ? finalBin : ''),
    sourceBin: scan._upiCurrentLocation?.binLocation || scan.sourceBin || (['OUTWARD', 'FITTED'].includes(scan.scanType) ? finalBin : ''),
    sourceLocationType: scan._upiSourceLocationType || (['OUTWARD', 'FITTED'].includes(scan.scanType) ? 'BIN' : ''),
    currentBin: scan.scanType === 'INWARD' ? finalBin : '',
    currentLocationType: scan.scanType === 'INWARD' ? 'BIN' : scan.scanType === 'FITTED' ? 'WORKSHOP' : scan.scanType === 'OUTWARD' ? 'OUTWARD' : scan.scanType === 'DAMAGE' ? 'DAMAGE' : '',
    upiStatus: scan.scanType === 'INWARD' ? 'AVAILABLE' : scan.scanType === 'FITTED' ? 'FITTED' : scan.scanType === 'OUTWARD' ? 'OUTWARD' : scan.scanType === 'DAMAGE' ? 'DAMAGE' : '',
    type: scan.scanType,
    scanType: scan.scanType,
    upiId: scan.upiId,
    upiCode: storedUpiToken,
    upiNo: storedUpiToken,
    dealerCode: scan.dealerCode,
    dealerName: scan.dealerName || (dealer ? dealer.dealerName : ''),
    auditId: scan.auditId || (dealer ? dealer.currentAuditId : ''),
    rawScan: scan.rawScanString,
    rawDecodedValue: scan.source?.rawDecodedValue ?? scan.rawScanString,
    barcodeFormat: scan.source?.barcodeFormat || 'UNKNOWN',
    parsedCode: scan.parsedCode,
    rawScanString: scan.rawScanString,
    rawBarcode: scan.rawScanString,
    rawQR: scan.rawScanString,
    rawUpi: scan.rawScanString,
    deviceId: scan.deviceId,
    deviceName: scan.deviceName,
    userId: req.user?.id || scan.userId || '',
    loginId: req.user?.username || req.user?.email || scan.loginId || '',
    staffName: req.user?.name || scan.staffName || '',
    userName: req.user?.name || req.user?.username || scanUserName(req, scan),
    ...scan._serverTransactionTracking,
    role,
    timestamp: finalSavedTime,
    synced: true,
    isSynced: true,
    scanTime: finalSavedTime,
    serverReceivedAt: scan.serverReceivedAt || finalSavedTime,
    mobileReceivedTime: scan.mobileReceivedTime || mobileTimestamp(scan) || '',
    mobileReceivedTimeUtc: scan.mobileReceivedTimeUtc || (mobileTime ? mobileTime.toISOString() : ''),
    syncBatchId: scan.syncBatchId || '',
    serverTimeZone: scan.serverTimeZone || '',
    clientScanId: scan.clientScanId,
    clientSyncKey: scan.clientSyncKey,
    syncKey: scan.syncKey,
    syncStatus: 'synced',
    scanStatus: scan.scanType === 'OUTWARD' ? 'OUTWARD_DONE' : 'ACCEPTED',
    syncError: '',
    source: normalizeSource(scan.scanSource || scan.source.source || scan.source.scanSource, 'mobile'),
    warnings,
    remarks: warnings.join(', '),
    ...smartBinAuditFields(scan),
    masterFound: Boolean(master),
    masterMatch: Boolean(master),
    isMasterMatched: Boolean(master)
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    markPerf('transactionSave');
    if (perfEnabled) console.info('[SCAN_TRANSACTION_TIMING]', JSON.stringify({ scanRequestId: clean(req.scanRequestId), durationMs: Math.round(performance.now() - transactionStartedAt), outcome: 'COMMIT' }));
    } catch (error) {
      if (perfEnabled) console.info('[SCAN_TRANSACTION_TIMING]', JSON.stringify({ scanRequestId: clean(req.scanRequestId), durationMs: Math.round(performance.now() - transactionStartedAt), outcome: 'FAILED', code: error.code || '' }));
      if (error.code === 'SCAN_REQUEST_REPLAY') return { status: 'synced', scan: error.existing, error: '', alreadyApplied: true };
      if (error.code === 'DUPLICATE_MANUAL_PART_BIN') {
        return duplicateResult({ status: 'duplicate', existing: error.existing,
          ...manualDuplicatePayload(error.existing, requestedQuantity(scan, 1)) }, scan);
      }
      if (error.code === 'DUPLICATE_UPI_SCAN') {
        const policy = {
          status: 'duplicate',
          existing: error.existing,
          upiDuplicate: true,
          reason: 'Duplicate QR/UPI already scanned',
          message: error.message
        };
        await logDuplicateScan(scan, error.existing, policy.reason);
        return duplicateResult(policy, scan);
      }
      if (error.code === 'UPI_LOCATION_CHANGED') {
        return {
          status: 'failed',
          httpStatus: 409,
          scan,
          error: error.message || (scan.scanType === 'OUTWARD' ? OUTWARD_SCANNED_STOCK_REQUIRED_MESSAGE : UPI_LOCATION_REQUIRED_MESSAGE)
        };
      }
      if (!isDuplicateKeyError(error)) throw error;
      const legacyBarcodeDuplicate = await findLegacyHeroBarcodeDuplicate(scan);
      if (legacyBarcodeDuplicate) {
        const policy = {
          status: 'duplicate',
          existing: legacyBarcodeDuplicate,
          upiDuplicate: true,
          reason: 'Duplicate Hero barcode already scanned',
          message: 'This barcode is already scanned.'
        };
        await logDuplicateScan(scan, legacyBarcodeDuplicate, policy.reason);
        return duplicateResult(policy, scan);
      }
      const retryExisting = duplicateQuery(scan) ? await Inventory.findOne(duplicateQuery(scan)).lean() : null;
      if (retryExisting) {
        await refreshInventoryUpiState(retryExisting).catch(() => undefined);
        await recordPartBinLocationFromScan(retryExisting).catch(() => undefined);
        emitEnterpriseRealtime(req.io || req.app.get('io'), [retryExisting]);
        return {
          status: 'synced',
          scan: retryExisting,
          error: '',
          alreadyApplied: true
        };
      }
      const smartBinDecision = smartBinDecisionAction(scan);
      if (!smartBinDecision || (!smartBinDecisionUsesExisting(smartBinDecision) && !smartBinDecisionAllowsNewLocation(smartBinDecision))) {
        const smartBinState = await smartBinWarningForScan(scan);
      if (smartBinState) return smartBinState;
    }
    const activeFilter = duplicatePolicy.activeUpiDuplicateFilter(scan);
    const existing = activeFilter
      ? await Inventory.findOne(activeFilter).sort({ timestamp: 1, createdAt: 1 }).lean()
      : await Inventory.findOne(duplicateQuery(scan)).lean();
    if (existing) await logDuplicateScan(scan, existing);
    return {
      status: 'duplicate',
      scan: existing || scan,
      error: existing && activeFilter ? duplicatePolicy.duplicateUpiMessage(existing) : 'Duplicate scan skipped'
    };
  }

  logSync('DB insert success', { id: doc._id, deviceId: doc.deviceId, partNumber: doc.partNumber, dealerCode: doc.dealerCode, qty: doc.qty, quantity: doc.quantity, syncKey: doc.syncKey });
  logSync('saved valid scan', { id: doc._id, partNumber: doc.partNumber, dealerCode: doc.dealerCode, source: 'mobile' });
  scheduleUpiStateRefreshAfterResponse(doc, req);
  markPerf('inventoryStateQueued');
  // Projection maintenance does not affect the committed stock row. Start it
  // immediately, but do not make the operator wait for its reads/ranking.
  // A missing projection still self-heals on the next smart-bin lookup.
  void recordPartBinLocationFromScan(doc, { incremental: true }).catch((error) => {
    logSync('part/bin projection update failed', { scanId: doc.uniqueScanId, error: error.message });
  });
  markPerf('binHistoryQueued');
  invalidateScanCaches(doc);
  await emitEnterpriseRealtime(req.io || req.app.get('io'), [doc]);
  markPerf('socketEnqueue');
  logPerf('synced');
  return { status: 'synced', scan: doc, error: '' };
}

async function syncSummary(activePort, dealerCode = '', req = null) {
  await Device.updateMany({ status: 'online', lastSeen: { $lt: liveCutoff() } }, { status: 'offline' });
  const dealer = upper(dealerCode);
  const scope = dealer ? { dealerCode: dealer } : {};
  const transactionScope = { ...scope, $and: [nonVerificationScanClause()] };
  const [pendingRecords, failedRecords, totalSynced, connectedDevices, lastSyncAt] = await Promise.all([
    Inventory.countDocuments({ ...transactionScope, $or: [{ syncStatus: 'pending' }, { isSynced: false }] }),
    Inventory.countDocuments({ ...transactionScope, syncStatus: 'failed' }),
    Inventory.countDocuments({ ...transactionScope, $or: [{ syncStatus: 'synced' }, { isSynced: true }, { synced: true }] }),
    Device.countDocuments({ ...scope, status: 'online', lastSeen: { $gte: liveCutoff() } }),
    latestSuccessfulSyncTime(dealer)
  ]);
  const info = serverInfo(
    activePort,
    '',
    req ? req.protocol : '',
    req ? (req.get('x-forwarded-host') || req.get('host') || '') : ''
  );
  const lastSync = lastSyncAt ? lastSyncAt.toISOString() : '';

  return {
    serverStatus: 'online',
    dealerCode: dealer,
    databaseStatus: isDatabaseReady() ? 'online' : 'offline',
    postgresStatus: isDatabaseReady() ? 'online' : 'offline',
    db: isDatabaseReady() ? 'connected' : 'disconnected',
    lastSync,
    lastSyncTime: lastSync,
    lastSuccessfulSyncAt: lastSync,
    hasSyncData: Boolean(lastSync),
    totalSynced,
    pendingRecords,
    failedRecords,
    connectedDevices,
    ip: info.ip,
    port: info.port,
    serverUrl: info.serverUrl,
    scanUrl: info.scanUrl,
    mobileWebUrl: info.mobileWebUrl,
    mobileScannerUrl: info.mobileScannerUrl,
    legacyMobileScannerUrl: info.legacyMobileScannerUrl,
    healthUrl: info.healthUrl,
    connectUrl: info.connectUrl,
    syncUrl: info.syncUrl
  };
}

async function pushHandler(req, res) {
  const io = req.io || req.app.get('io');
  const startedAt = new Date();
  const perfEnabled = process.env.SCAN_PERF_LOGS === 'true';
  const perfStartedAt = performance.now();
  let perfMarkAt = perfStartedAt;
  const perfStages = {};
  const markBatchPerf = (stage) => {
    if (!perfEnabled) return;
    const now = performance.now();
    perfStages[stage] = Math.round(now - perfMarkAt);
    perfMarkAt = now;
  };
  const logBatchPerf = (status) => {
    if (perfEnabled) console.info('[SCAN_PERF_SYNC_BULK]', JSON.stringify({
      totalMs: Math.round(performance.now() - perfStartedAt),
      stagesMs: perfStages,
      status
    }));
  };
  const syncBatchId = (randomUUID && randomUUID()) || `batch-${Date.now()}`;
  const serverTimeZone = (Intl && Intl.DateTimeFormat && Intl.DateTimeFormat().resolvedOptions().timeZone) || 'UTC';
  try {
    const body = Array.isArray(req.body) ? { scans: req.body } : req.body || {};
    if (isLocalhostUrl(body.serverUrl)) {
      return res.status(400).json({ success: false, message: 'Use automatic discovery, daksh.local, or the temporary pairing QR for the mobile server URL.' });
    }

    const incomingRaw = incomingScansFromBody(body);
    markBatchPerf('decodeAndNormalizeRequest');
    logSync('server request received', {
      route: req.originalUrl,
      method: req.method,
      batchId: syncBatchId,
      deviceId: clean(body.deviceId || (incomingRaw[0] && incomingRaw[0].deviceId)),
      receivedCount: incomingRaw.length,
      ...dateDebugPayload({
        serverTime: startedAt,
        mobileTime: incomingRaw[0] ? mobileTimestamp(incomingRaw[0]) : ''
      }),
      bodyKeys: Object.keys(body).slice(0, 30),
      sample: incomingRaw.map((item) => ({
        scanId: clean(item.scanId || item.uniqueScanId || item.mobileScanId || item.localId),
        partNumber: clean(item.partNumber || item.partNo || item.part || item.sku || item.itemCode),
        dealerCode: clean(item.dealerCode || item.dealer),
        scanType: clean(item.scanType || item.action || item.type),
        qty: clean(item.qty || item.quantity),
        rawBarcode: clean(item.rawBarcode || item.rawScanValue || item.rawScan || item.rawScanString),
        upiId: clean(item.upiId || item.upiSequence || item.id),
        mobileReceivedTime: mobileTimestamp(item),
        batchId: syncBatchId
      }))
    });
    if (!incomingRaw.length) {
      logSync('request rejected', { reason: 'No scan records in request', bodyKeys: Object.keys(body).slice(0, 20) });
      return res.status(400).json({
        success: false,
        message: 'No scan records received from mobile. Please scan an item first, then sync again.',
        receivedCount: 0,
        insertedCount: 0,
        syncedCount: 0,
        synced: 0,
        duplicateCount: 0,
        failedCount: 0,
        failed: 0,
        invalidCleanedCount: 0
      });
    }
    const requestedDealerCode = upper(body.activeDealerId || body.dealerId || body.dealerCode || req.activeDealerId || (incomingRaw[0] && incomingRaw[0].dealerCode));
    if (req.user && requestedDealerCode) {
      const access = await auth.validateUserDealerAccess(req.user, requestedDealerCode);
      if (!access.allowed) {
        return res.status(403).json({
          success: false,
          message: 'Unauthorized dealer access',
          requestedDealer: access.requestedDealer,
          userDealerAccess: access.userDealerAccess
        });
      }
    }
    const mismatchedDealer = incomingRaw.find((item) => {
      const itemDealer = upper(item.activeDealerId || item.dealerId || item.dealerCode || item.dealer);
      return itemDealer && requestedDealerCode && itemDealer !== requestedDealerCode;
    });
    if (mismatchedDealer) {
      return res.status(403).json({
        success: false,
        message: 'Scan dealer does not match selected dealer',
        requestedDealer: requestedDealerCode,
        scanDealer: upper(mismatchedDealer.dealerCode || mismatchedDealer.dealer)
      });
    }
    const activeAudit = await activeAuditForDealer(requestedDealerCode);
    markBatchPerf('activeAuditAndContext');
    if (!activeAudit) {
      logSync('request rejected', { reason: 'No active audit', requestedDealerCode, receivedCount: incomingRaw.length });
      return res.json({
        success: false,
        message: noActiveAuditMessage(requestedDealerCode),
        activeAudit: null,
        receivedCount: incomingRaw.length,
        failedCount: incomingRaw.length,
        failed: incomingRaw.length
      });
    }
    const activeAuditPayload = publicAudit(activeAudit);
    if (requestedDealerCode && requestedDealerCode !== upper(activeAudit.dealerCode)) {
      const payload = {
        success: false,
        message: `Wrong dealer mapping. Active audit dealer is ${upper(activeAudit.dealerCode)}, received ${requestedDealerCode}.`,
        receivedCount: incomingRaw.length,
        insertedCount: 0,
        verifiedInsertedCount: 0,
        duplicateCount: 0,
        failedCount: incomingRaw.length,
        verificationResult: 'wrong_dealer_mapping',
        diagnostics: {
          failedStage: 'DEALER SELECTED',
          recommendedFix: 'Select the dealer linked to the active audit before scanning or start the correct audit from admin.'
        }
      };
      await SyncLog.create({
        deviceId: clean(body.deviceId || (incomingRaw[0] && incomingRaw[0].deviceId)),
        dealerCode: requestedDealerCode,
        auditId: activeAuditPayload.auditId,
        route: req.originalUrl,
        status: 'rejected',
        receivedCount: incomingRaw.length,
        failedCount: incomingRaw.length,
        message: payload.message,
        diagnostics: payload.diagnostics
      }).catch(() => undefined);
      return res.status(409).json(payload);
    }
    const activeAuditIdForSync = clean(activeAudit.auditId || activeAudit._id);
    const blockedContextRows = incomingRaw.flatMap((item, index) => {
      const itemDealer = upper(item.activeDealerId || item.dealerId || item.dealerCode || item.dealer || requestedDealerCode);
      let itemAudit = clean(item.auditId || item.auditSessionId);
      if (itemDealer !== upper(activeAudit.dealerCode)) {
        return [{ row: index + 1, scanId: clean(item.scanId || item.uniqueScanId || item.localId), status: 'SYNC_BLOCKED_DEALER_MISMATCH', errorMessage: 'SYNC_BLOCKED_DEALER_MISMATCH', reason: 'Offline scan dealer does not match the authenticated dealer.' }];
      }
      if (!itemAudit) {
        // Older APK builds did not persist auditId on every offline row. The
        // authenticated batch dealer scopes this recovery to its active audit;
        // rows with an explicit, different audit below remain blocked.
        itemAudit = activeAuditIdForSync;
        item.auditId = itemAudit;
        item.auditSessionId = itemAudit;
      }
      if (itemAudit !== activeAuditIdForSync) {
        return [{ row: index + 1, scanId: clean(item.scanId || item.uniqueScanId || item.localId), status: 'SYNC_BLOCKED_AUDIT_MISMATCH', errorMessage: 'SYNC_BLOCKED_AUDIT_MISMATCH', reason: 'Offline scan audit does not match the active audit.' }];
      }
      return [];
    });
    if (blockedContextRows.length) {
      return res.status(409).json({
        success: false,
        code: 'OFFLINE_CONTEXT_REVIEW_REQUIRED',
        message: 'One or more offline scans have missing or mismatched dealer/audit context. Records were retained for review.',
        receivedCount: incomingRaw.length,
        insertedCount: 0,
        syncedCount: 0,
        failedCount: blockedContextRows.length,
        failedRows: blockedContextRows
      });
    }
    const incoming = incomingRaw.map((item) => ({
      ...item,
      serverReceivedAt: new Date(),
      syncBatchId,
      serverTimeZone,
      dealerCode: activeAudit.dealerCode,
      dealerName: activeAudit.dealerName,
      auditId: activeAudit.auditId,
      deviceId: item.deviceId || body.deviceId,
      serverUrl: item.serverUrl || body.serverUrl
    }));
    const deviceId = clean(body.deviceId || (incoming[0] && incoming[0].deviceId));
    const dealerCode = upper(activeAudit.dealerCode);
    const activeAuditId = clean(activeAudit.auditId || activeAudit._id);
    const hasUniqueUpiMovement = incoming.some((item) => {
      const normalized = normalizeScan(item);
      return item.cameraDecoded === true || Boolean(duplicatePolicy.uniqueUpiIdentityToken(normalized))
        || (!isManualEntry(normalized) && Boolean(normalized.rawScanString))
        || (['OUTWARD', 'FITTED'].includes(normalized.scanType) && Boolean(upiCodeValue(normalized)));
    });
    if (hasUniqueUpiMovement) {
      const logs = [];
      const failedRows = [];
      const insertedRecords = [];
      let insertedCount = 0;
      let duplicateCount = 0;
      let failedCount = 0;
      const configuredConcurrency = Number(process.env.SCAN_SYNC_CONCURRENCY || 4);
      const concurrency = Math.max(1, Math.min(8, Number.isFinite(configuredConcurrency) ? configuredConcurrency : 4));
      const processedRows = await mapWithConcurrency(incoming, concurrency, async (item, index) => {
        const normalized = normalizeScan(item);
        const ack = ackMetaFromScan(normalized, index + 1);
        try {
          return { index, normalized, ack, result: await saveNormalizedScan(normalized, req, { priority: 'batch' }) };
        } catch (error) {
          return { index, normalized, ack, error };
        }
      });
      processedRows.forEach(({ index, normalized, ack, result, error }) => {
        if (error) {
          failedCount += 1;
          const reason = error.message || 'Scan could not be saved';
          failedRows.push({ row: index + 1, scanId: ack.scanId, partNumber: normalized.partNumber, reason, status: 'failed' });
          logs.push(syncLogFromAck(normalized, ack, 'failed', reason));
          return;
        }
        const status = clean(result.status).toLowerCase();
        if (status === 'synced' || status === 'verification') {
          const logStatus = result.updated ? 'synced' : 'inserted';
          logs.push(syncLogFromAck(result.scan || normalized, ack, logStatus));
          if (logStatus === 'inserted') insertedCount += 1;
          if (result.scan && !result.updated) insertedRecords.push(publicScanRow(result.scan));
        } else if (status === 'duplicate') {
          duplicateCount += 1;
          logs.push(syncLogFromAck(result.scan || normalized, ack, 'duplicate', result.message || result.error || 'Duplicate scan skipped'));
        } else {
          failedCount += 1;
          const reason = result.message || result.error || 'Scan could not be saved';
          failedRows.push({ row: index + 1, scanId: ack.scanId, partNumber: normalized.partNumber, reason, status: 'failed' });
          logs.push(syncLogFromAck(result.scan || normalized, ack, 'failed', reason));
        }
      });
      markBatchPerf('concurrentUpiSave');
      const syncedCount = insertedCount + logs.filter((item) => item.status === 'synced').length;
      logBatchPerf('completed');
      return res.json({
        success: failedCount === 0,
        activeAudit: activeAuditPayload,
        dealerCode,
        dealerName: activeAuditPayload.dealerName,
        auditId: activeAuditId,
        receivedCount: incoming.length,
        insertedCount,
        verifiedInsertedCount: insertedCount,
        syncedCount,
        duplicateCount,
        failedCount,
        failedRows,
        insertedRecords,
        logs,
        syncBatchId,
        completedAt: new Date().toISOString(),
        synced: syncedCount,
        duplicates: duplicateCount,
        failed: failedCount,
        message: failedCount ? `${failedCount} scan(s) need attention` : 'Mobile sync completed successfully'
      });
    }
    const requestUserContext = await resolveScanUserContext(req, { ...body, deviceId });
    const logs = [];
    const failedRows = [];
    const errors = [];
    let invalidCleanedCount = 0;

    if (io) {
      io.emit('sync:started', { startedAt, count: incoming.length, deviceId });
      logSync('socket broadcast success', { event: 'sync:started', count: incoming.length, deviceId });
    }

    let normalized = incoming.map((item, index) => {
      const scan = applyActiveAudit(normalizeScan({ ...item, deviceId: item.deviceId || deviceId }), activeAudit);
      applyUserContext(scan, requestUserContext);
      // persist batch identifiers and server timezone info on each scan
      scan.syncBatchId = item.syncBatchId || syncBatchId;
      scan.serverTimeZone = item.serverTimeZone || serverTimeZone;
      scan.qrFingerprint = isManualEntry(scan) ? '' : makeQrFingerprint(scan);
      scan.rawUpiHash = duplicatePolicy.rawUpiHash(scan);
      scan.globalUpiKey = duplicatePolicy.globalUpiKey(scan);
      return { index, scan };
    });
    normalized.forEach(({ scan }) => {
      if (isManualEntry(scan)) scan.qrFingerprint = '';
      scan.rawUpiHash = duplicatePolicy.rawUpiHash(scan);
      scan.globalUpiKey = duplicatePolicy.globalUpiKey(scan);
    });
    const verificationResults = [];
    const transactionRows = [];
    for (const item of normalized) {
      if (item.scan.scanType === 'VERIFICATION') {
        verificationResults.push(await inventory.verifyPartOnly({
          rawScan: item.scan.rawScanString,
          partNumber: item.scan.partNumber,
          dealerCode: item.scan.dealerCode,
          auditId: item.scan.auditId
        }));
      } else {
        transactionRows.push(item);
      }
    }
    normalized = transactionRows;
    if (!normalized.length) {
      return res.json({
        success: true,
        activeAudit: activeAuditPayload,
        dealerCode: activeAuditPayload.dealerCode,
        dealerName: activeAuditPayload.dealerName,
        auditId: activeAuditPayload.auditId,
        receivedCount: 0,
        insertedCount: 0,
        syncedCount: 0,
        duplicateCount: 0,
        failedCount: 0,
        failedRows: [],
        invalidCleanedCount: 0,
        insertedRecords: [],
        verifiedInsertedCount: 0,
        synced: 0,
        duplicates: 0,
        failed: 0,
        logs: [],
        verificationResults,
        message: verificationResults[0]?.message || 'Verification completed'
      });
    }
    const partNumbers = Array.from(new Set(normalized.map((item) => item.scan.partNumber).filter(Boolean)));
    const dealerCodes = Array.from(new Set(normalized.map((item) => item.scan.dealerCode).filter(Boolean)));
    const normalizedScanIds = normalized.map((item) => item.scan.uniqueScanId).filter(Boolean);
    const normalizedSyncKeys = normalized.map((item) => item.scan.syncKey).filter(Boolean);
    const normalizedQrFingerprints = normalized.map((item) => item.scan.qrFingerprint).filter(Boolean);
    const normalizedGlobalUpiKeys = normalized.map((item) => item.scan.globalUpiKey).filter(Boolean);
    const fittedDuplicateClauses = normalized
      .map((item) => item.scan)
      .filter((scan) => scan.scanType === 'FITTED' && scan.dealerCode && scan.partNumber && scan.regdNo && scan.jobCardNo)
      .map((scan) => ({
        dealerCode: upper(scan.dealerCode),
        auditId: clean(scan.auditId),
        scanType: 'FITTED',
        regdNo: upper(scan.regdNo),
        jobCardNo: upper(scan.jobCardNo),
        $or: [
          { normalizedPartNumber: normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part) },
          { partNumber: normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part) },
          { part: normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part) }
        ]
      }));
    const [catalogueMasters, dealers, existingScans] = await Promise.all([
      MasterCatalogue.find({ normalizedPartNumber: { $in: partNumbers } }).lean(),
      Dealer.find({ dealerCode: { $in: dealerCodes } }).lean(),
      Inventory.find({
        $or: [
          { uniqueScanId: { $in: normalizedScanIds } },
          { scanId: { $in: normalizedScanIds } },
          { syncKey: { $in: normalizedSyncKeys } },
          { qrFingerprint: { $in: normalizedQrFingerprints } },
          { globalUpiKey: { $in: normalizedGlobalUpiKeys } },
          ...fittedDuplicateClauses
        ]
        }).select('uniqueScanId scanId syncKey qrFingerprint rawUpiHash globalUpiKey rawScan rawScanString rawUpi upiNo upiId dealerCode auditId syncBatchId userId loginId userName staffName binLocation bin scanType type normalizedPartNumber partNumber part regdNo jobCardNo qty quantity mrp scanMRP manualMRP valuationMRP finalMRP valuationSource currentCatalogueMRP currentCatalogueDLC dlc timestamp scanTime createdAt').lean()
    ]);
    markBatchPerf('masterDealerAndDuplicateLookups');
    const masterByPart = new Map();
    const masterByDealer = new Map();
    catalogueMasters.map(cataloguePayload).forEach((master) => {
      const partNo = normalizePartNumber(master.normalizedPartNumber || master.partNo || master.partNumber);
      if (!partNo) return;
      if (!masterByPart.has(partNo)) masterByPart.set(partNo, master);
      if (master.dealerCode) masterByDealer.set(`${partNo}::${upper(master.dealerCode)}`, master);
    });
    const dealerByCode = new Map(dealers.map((dealer) => [dealer.dealerCode, dealer]));
    const existingScanIds = new Set();
    const existingIdentityByKey = new Map();
    existingScans.forEach((scan) => {
      const identity = {
        _id: scan._id,
        uniqueScanId: scan.uniqueScanId,
        scanId: scan.scanId,
        qrFingerprint: scan.qrFingerprint,
        rawUpiHash: scan.rawUpiHash,
        globalUpiKey: scan.globalUpiKey,
        partNumber: scan.partNumber,
        part: scan.part,
        binLocation: scan.binLocation,
        bin: scan.bin,
        timestamp: scan.timestamp,
        scanTime: scan.scanTime,
        createdAt: scan.createdAt,
        qty: scan.qty,
        quantity: scan.quantity,
        mrp: scan.mrp,
        scanMRP: scan.scanMRP,
        manualMRP: scan.manualMRP,
        valuationMRP: scan.valuationMRP,
        finalMRP: scan.finalMRP,
        valuationSource: scan.valuationSource
      };
      const scanDealer = upper(scan.dealerCode);
      const scanAudit = clean(scan.auditId);
      const scanType = upper(scan.scanType || scan.type);
      const scanBin = upper(scan.binLocation || scan.bin);
      const scanUser = identityUserKey(scan);
      const scanSession = identitySessionKey(scan);
      if (scanType === 'FITTED') {
        const fittedKey = [
          scanDealer,
          scanAudit,
          normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part),
          upper(scan.regdNo),
          upper(scan.jobCardNo),
          'FITTED'
        ].join('::');
        existingScanIds.add(fittedKey);
        existingIdentityByKey.set(fittedKey, identity);
      }
      if (scan.uniqueScanId) {
        existingScanIds.add(scan.uniqueScanId);
        existingIdentityByKey.set(scan.uniqueScanId, identity);
      }
      if (scan.scanId) {
        existingScanIds.add(scan.scanId);
        existingIdentityByKey.set(scan.scanId, identity);
      }
      if (scan.syncKey) {
        existingScanIds.add(scan.syncKey);
        existingIdentityByKey.set(scan.syncKey, identity);
      }
      if (scan.qrFingerprint) {
        existingScanIds.add(scan.qrFingerprint);
        existingIdentityByKey.set(scan.qrFingerprint, identity);
      }
      if (scan.globalUpiKey) {
        const scopedKey = duplicatePolicy.scopedGlobalUpiKey(scan, scan.globalUpiKey);
        existingScanIds.add(scopedKey);
        existingIdentityByKey.set(scopedKey, identity);
      }
    });
    const duplicateScanIds = new Set();
    const operations = [];
    const insertDocs = [];
    const insertMeta = [];

    for (const { scan, index } of normalized) {
      if (scan.scanType === 'FITTED') {
        inventory.prepareFittedScan(scan, scan.quantity || 1);
      }
    if (['OUTWARD', 'FITTED'].includes(scan.scanType)) {
      const detected = await autoDetectOutwardBin(scan);
      if (detected && detected.binLocation) {
        scan.binLocation = detected.binLocation;
        scan.autoDetectedBin = false;
        scan.binSelectionMode = 'MANUAL';
        scan.stockDeductedFromBin = detected.binLocation;
        } else {
          scan._autoBinError = NO_OUTWARD_STOCK_MESSAGE;
        }
      } else if (['INWARD', 'DAMAGE'].includes(scan.scanType)) {
        scan.binSelectionMode = 'MANUAL';
        scan.autoDetectedBin = false;
        scan.stockDeductedFromBin = '';
      }
    }

    for (const { index, scan } of normalized) {
      const master = masterByDealer.get(`${scan.normalizedPartNumber || scan.partNumber}::${upper(scan.dealerCode)}`) || masterByPart.get(scan.normalizedPartNumber || scan.partNumber);
      const manualEntry = isManualEntry(scan);
      const masterPrice = master ? await getMasterPrice(scan.partNumber, scan.dealerCode, master, scan.auditId) : null;
      logSync('row normalized', {
        extractedPartNumber: scan.partNumber || '',
        masterMatch: Boolean(master)
      });
      if (!scan.dealerCode && master && master.dealerCode) scan.dealerCode = master.dealerCode;
      const dealer = scan.dealerCode ? dealerByCode.get(scan.dealerCode) : null;

      const rowErrors = [];
      if (!scan.partNumber) rowErrors.push('partNumber missing');
      if (scan.partNumber && !isValidPartNumber(scan.partNumber)) rowErrors.push('invalid partNumber format');
      if (['INWARD', 'OUTWARD', 'FITTED', 'DAMAGE'].includes(scan.scanType) && !scan.binLocation) rowErrors.push(BIN_REQUIRED_MESSAGE);
      if (scan.scanType === 'FITTED') {
        if (!scan.regdNo || !scan.jobCardNo) rowErrors.push('Regd No and Job Card No are required for fitted parts.');
      }
      if (['OUTWARD', 'FITTED'].includes(scan.scanType) && scan._autoBinError) rowErrors.push(scan._autoBinError);
      if (!scan.dealerCode) rowErrors.push('dealerCode missing');
      if (scan.dealerCode && !dealer) rowErrors.push('Valid dealer code is required');
      if (!VALID_TYPES.includes(scan.scanType)) rowErrors.push('invalid scanType');
      if (!(scan.timestamp instanceof Date) || Number.isNaN(scan.timestamp.getTime())) rowErrors.push('invalid timestamp');
      if (scan.quantity === undefined || scan.quantity === null || Number.isNaN(Number(scan.quantity))) rowErrors.push('qty missing or invalid');
      if (!(Number(scan.quantity) > 0)) rowErrors.push('qty must be greater than zero');
      if (master && masterPriceMissing(masterPrice)) rowErrors.push(MISSING_PART_MASTER_PRICE_MESSAGE);
      if (!master) {
        scan.manualMasterMissing = true;
      }

      if (rowErrors.length) {
        const isInvalidLocalRecord = rowErrors.some((reason) => /scanId missing|partNumber missing/.test(reason));
        if (!master && (scan.rawScanString || scan.rawScan || scan.rawUpi || scan.upiId || scan.partNumber)) {
          logMasterValidationFailure(scan, INVALID_PART_MESSAGE).catch(() => undefined);
          masterValidation.rejectNotInMasterScan({
            ...scan,
            rawScannedValue: scan.rawScanString || scan.rawScan || scan.rawUpi || scan.upiId || '',
            extractedPartNumber: scan.partNumber,
            originalScanId: scan.uniqueScanId,
            source: normalizeSource(scan.scanSource || scan.source?.source || scan.source?.scanSource || scan.source, 'mobile'),
            sourceRoute: req.originalUrl,
            defaultScanMode: 'Sync'
          }, console).catch(() => undefined);
        }
        const failed = {
          row: index + 1,
          scanId: scan.uniqueScanId,
          partNumber: scan.partNumber,
          reason: rowErrors.join(', '),
          status: isInvalidLocalRecord ? 'invalid' : 'failed'
        };
        if (isInvalidLocalRecord) invalidCleanedCount += 1;
        failedRows.push(failed);
        logs.push(syncLogFromAck(
          scan,
          ackMetaFromScan(scan, index + 1),
          isInvalidLocalRecord ? 'invalid' : 'failed',
          isInvalidLocalRecord ? 'Invalid record cleaned' : failed.reason
        ));
        logSync('row validation failed', {
          row: index + 1,
          extractedPartNumber: scan.partNumber,
          scanId: scan.uniqueScanId,
          partNumber: scan.partNumber,
          dealerCode: scan.dealerCode,
          scanType: scan.scanType,
          masterMatch: Boolean(master),
          qty: scan.quantity,
          errors: rowErrors
        });
        continue;
      }

      const fittedKey = scan.scanType === 'FITTED'
        ? [
            upper(scan.dealerCode),
            clean(scan.auditId),
            normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part),
            upper(scan.regdNo),
            upper(scan.jobCardNo),
            'FITTED'
          ].join('::')
        : '';
      const identityBin = upper(scan.binLocation || scan.bin);
      const identityType = upper(scan.scanType || scan.type);
      const identityAudit = clean(scan.auditId);
      const identityUser = identityUserKey(scan);
      const identitySession = identitySessionKey(scan);
      scan.rawUpiHash = scan.rawUpiHash || duplicatePolicy.rawUpiHash(scan);
      scan.globalUpiKey = duplicatePolicy.globalUpiKey(scan);
      scan.upiCode = scan.upiCode || upiCodeValue(scan);
      scan.movementType = scan.movementType || movementTypeValue(scan);
      scan.activeInventory = scan.activeInventory !== undefined ? scan.activeInventory : scan.movementType === 'INWARD';
      const fittedDuplicate = fittedKey && (existingScanIds.has(fittedKey) || duplicateScanIds.has(fittedKey));
      const storedIdentityDuplicate = Boolean(
        (scan.uniqueScanId && existingScanIds.has(scan.uniqueScanId))
        || (scan.scanId && existingScanIds.has(scan.scanId))
        || (scan.syncKey && existingScanIds.has(scan.syncKey))
      );
      const batchIdentityDuplicate = Boolean(
        (scan.uniqueScanId && duplicateScanIds.has(scan.uniqueScanId))
        || (scan.scanId && duplicateScanIds.has(scan.scanId))
        || (scan.syncKey && duplicateScanIds.has(scan.syncKey))
      );
      const activeFilter = duplicatePolicy.activeUpiDuplicateFilter(scan);
      const activeDuplicate = activeFilter
        ? await Inventory.findOne(activeFilter).sort({ timestamp: 1, createdAt: 1 }).lean()
        : null;
      const globalUpiKey = scan.globalUpiKey || duplicatePolicy.globalUpiKey(scan);
      const scopedGlobalKey = duplicatePolicy.scopedGlobalUpiKey(scan, globalUpiKey);
      const storedQrDuplicate = Boolean(scopedGlobalKey && existingScanIds.has(scopedGlobalKey));
      const batchQrDuplicate = Boolean(scopedGlobalKey && duplicateScanIds.has(scopedGlobalKey));
      const normalDuplicate = Boolean(activeDuplicate || (!fittedKey && (storedIdentityDuplicate || batchIdentityDuplicate || storedQrDuplicate || batchQrDuplicate)));
      if (fittedDuplicate || normalDuplicate) {
        if (fittedKey) duplicateScanIds.add(fittedKey);
        if (scopedGlobalKey) duplicateScanIds.add(scopedGlobalKey);
        let existingIdentity = activeDuplicate || existingIdentityByKey.get(fittedKey) || existingIdentityByKey.get(scopedGlobalKey) || existingIdentityByKey.get(scan.uniqueScanId) || existingIdentityByKey.get(scan.scanId) || existingIdentityByKey.get(scan.syncKey) || existingIdentityByKey.get(scan.qrFingerprint) || {};
        existingIdentity = await backfillDuplicateMrp(existingIdentity, scan, { manualEntry, req });
        const duplicateMessage = activeDuplicate
          ? duplicatePolicy.duplicateUpiMessage(existingIdentity)
          : fittedKey
          ? 'Fitted part already exists for this vehicle/job card'
          : (storedQrDuplicate || batchQrDuplicate)
          ? duplicatePolicy.duplicateUpiMessage(existingIdentity)
          : 'Duplicate exact scan skipped';
        logDuplicateScan(scan, existingIdentity, duplicateMessage).catch(() => undefined);
        logSync('duplicate scan skipped', {
          row: index + 1,
          scanId: scan.uniqueScanId,
          qrFingerprint: scan.qrFingerprint,
          partNumber: scan.partNumber,
          dealerCode: scan.dealerCode,
          existing: existingIdentity || 'same request batch'
        });
        logs.push(syncLogFromAck(scan, ackMetaFromScan(scan, index + 1), 'duplicate', duplicateMessage));
        continue;
      }
      const manualPartBinDuplicate = manualEntry ? await findManualPartBinDuplicate(scan) : null;
      if (manualPartBinDuplicate) {
        const requestedQty = requestedQuantity(scan, 1);
        const manualPolicy = {
          ok: false,
          status: 'duplicate',
          existing: manualPartBinDuplicate,
          ...manualDuplicatePayload(manualPartBinDuplicate, requestedQty)
        };
        const confirmedUpdate = await confirmedDuplicateUpdate(manualPolicy, scan, req);
        if (confirmedUpdate && confirmedUpdate.status === 'synced') {
          const statusMessage = confirmedUpdate.message || 'Manual quantity updated';
          logs.push(syncLogFromAck(confirmedUpdate.scan || scan, ackMetaFromScan(scan, index + 1), 'synced', statusMessage));
          if (scan.uniqueScanId) duplicateScanIds.add(scan.uniqueScanId);
          if (scan.scanId) duplicateScanIds.add(scan.scanId);
          if (scan.syncKey) duplicateScanIds.add(scan.syncKey);
          logSync('manual quantity updated from mobile bulk sync', {
            row: index + 1,
            scanId: scan.uniqueScanId,
            partNumber: scan.partNumber,
            binLocation: scan.binLocation,
            addedQuantity: confirmedUpdate.addedQuantity,
            newQuantity: confirmedUpdate.newQuantity
          });
          continue;
        }
        if (confirmedUpdate && confirmedUpdate.status === 'failed') {
          const reason = confirmedUpdate.error || 'Saved scan quantity update failed';
          failedRows.push({ row: index + 1, scanId: scan.uniqueScanId, partNumber: scan.partNumber, reason, status: 'failed' });
          errors.push(reason);
          logs.push(syncLogFromAck(scan, ackMetaFromScan(scan, index + 1), 'failed', reason));
          continue;
        }
        const duplicateMessage = manualPolicy.message || 'Manual part already exists in this bin';
        logDuplicateScan(scan, manualPartBinDuplicate, duplicateMessage).catch(() => undefined);
        logs.push(syncLogFromAck(scan, ackMetaFromScan(scan, index + 1), 'duplicate', duplicateMessage));
        logSync('manual same-bin duplicate skipped from mobile bulk sync', {
          row: index + 1,
          scanId: scan.uniqueScanId,
          partNumber: scan.partNumber,
          binLocation: scan.binLocation
        });
        continue;
      }
      if (scan.uniqueScanId) duplicateScanIds.add(scan.uniqueScanId);
      if (scan.scanId) duplicateScanIds.add(scan.scanId);
      if (scan.syncKey) duplicateScanIds.add(scan.syncKey);
      scan.qrFingerprint = manualEntry || fittedKey ? '' : makeQrFingerprint(scan);
      if (fittedKey) duplicateScanIds.add(fittedKey);
      if (scopedGlobalKey) {
        duplicateScanIds.add(scopedGlobalKey);
        existingIdentityByKey.set(scopedGlobalKey, scan);
      }

      const finalQty = Number(scan.quantity || 1);
      const finalBin = scan.binLocation;
      const valueFields = valuationFields({ masterPrice, master, qty: finalQty });
      const warnings = master ? [] : [INVALID_PART_MESSAGE];
      const finalDlc = Number(valueFields.dlc || 0);
      const doc = {
        uniqueScanId: scan.uniqueScanId,
        scanId: scan.uniqueScanId,
        qrFingerprint: scan.qrFingerprint,
        rawUpiHash: scan.rawUpiHash,
        globalUpiKey: scan.globalUpiKey,
        upiCode: scan.upiCode || upiCodeValue(scan),
        part: scan.partNumber,
        partNumber: scan.partNumber,
        normalizedPartNumber: scan.normalizedPartNumber || scan.partNumber,
        partName: master ? master.partDescription || master.partName || '' : '',
        partDescription: master ? master.partDescription || master.partName || '' : '',
        model: master && master.model ? master.model : '',
        year: master && (master.manufacturingYear || master.year) ? (master.manufacturingYear || master.year) : '',
        manufacturingYear: master && (master.manufacturingYear || master.year) ? (master.manufacturingYear || master.year) : '',
        category: resolveCategoryFromMaster(master || {}),
        productCategory: resolveCategoryFromMaster(master || {}),
        productGroup: master ? master.productGroup || '' : '',
        partSubGroup: master ? master.partSubGroup || '' : '',
        qty: finalQty,
        quantity: finalQty,
        scanEventCount: 1,
        encodedQuantity: scan.parsed?.quantityProvided ? scan.parsed.qty : null,
        transactionQuantity: finalQty,
        mrp: valueFields.mrp,
        scanMRP: valueFields.scanMRP,
        manualMRP: valueFields.manualMRP,
        valuationMRP: valueFields.valuationMRP,
        valuationSource: valueFields.valuationSource,
        finalInventoryValue: valueFields.finalInventoryValue,
        finalMRP: Number(valueFields.valuationMRP || 0),
        defaultMRP: valueFields.defaultMRP,
        currentCatalogueMRP: valueFields.currentCatalogueMRP,
        mrpStatus: valueFields.mrpStatus,
        mrpPendingUpdatedAt: valueFields.mrpPendingUpdatedAt,
        priceHistoryId: valueFields.priceHistoryId,
        pricePeriodFrom: valueFields.pricePeriodFrom,
        pricePeriodTo: valueFields.pricePeriodTo,
        pricePeriodMatched: valueFields.pricePeriodMatched,
        pricePeriodStatus: valueFields.pricePeriodStatus,
        dlc: finalDlc,
        movementType: scan.movementType || movementTypeValue(scan),
        activeInventory: (scan.movementType || movementTypeValue(scan)) === 'INWARD',
        remainingQty: (scan.movementType || movementTypeValue(scan)) === 'INWARD' ? finalQty : 0,
        bin: finalBin,
        binLocation: finalBin,
        autoDetectedBin: Boolean(scan.autoDetectedBin),
        binSelectionMode: scan.binSelectionMode || 'MANUAL',
        regdNo: scan.regdNo || '',
        jobCardNo: scan.jobCardNo || '',
        isFitted: scan.scanType === 'FITTED',
        fittedQty: scan.scanType === 'FITTED' ? finalQty : 0,
        fittedLocation: scan.scanType === 'FITTED' ? 'VEHICLE' : '',
        status: scan.scanType === 'FITTED' ? 'FITTED_PENDING' : scan.scanType === 'DAMAGE' ? 'DAMAGE_STOCK' : '',
        stockDeductedFromBin: scan.stockDeductedFromBin || (['OUTWARD', 'FITTED'].includes(scan.scanType) ? finalBin : ''),
        sourceBin: scan._upiCurrentLocation?.binLocation || scan.sourceBin || (['OUTWARD', 'FITTED'].includes(scan.scanType) ? finalBin : ''),
        sourceLocationType: scan._upiSourceLocationType || (['OUTWARD', 'FITTED'].includes(scan.scanType) ? 'BIN' : ''),
        currentBin: scan.scanType === 'INWARD' ? finalBin : '',
        currentLocationType: scan.scanType === 'INWARD' ? 'BIN' : scan.scanType === 'FITTED' ? 'WORKSHOP' : scan.scanType === 'OUTWARD' ? 'OUTWARD' : scan.scanType === 'DAMAGE' ? 'DAMAGE' : '',
        upiStatus: scan.scanType === 'INWARD' ? 'AVAILABLE' : scan.scanType === 'FITTED' ? 'FITTED' : scan.scanType === 'OUTWARD' ? 'OUTWARD' : scan.scanType === 'DAMAGE' ? 'DAMAGE' : '',
        type: scan.scanType,
        scanType: scan.scanType,
        upiId: scan.upiId,
        upiNo: scan.upiNo || scan.upiId || scan.upiCode,
        dealerCode: scan.dealerCode,
        dealerName: scan.dealerName || (dealer ? dealer.dealerName : ''),
        auditId: scan.auditId || (dealer ? dealer.currentAuditId : ''),
        rawScan: scan.rawScanString,
        rawScanString: scan.rawScanString,
        rawBarcode: scan.rawScanString,
        rawQR: scan.rawScanString,
        rawUpi: scan.rawScanString,
        deviceId: scan.deviceId,
        deviceName: scan.deviceName,
        userId: req.user?.id || scan.userId || '',
        loginId: req.user?.username || req.user?.email || scan.loginId || '',
        staffName: req.user?.name || scan.staffName || '',
        userName: req.user?.name || req.user?.username || scanUserName(req, scan),
        ...require('../utils/transactionTracking').transactionTracking({ ...scan,
          transactionUserId: req.user?.id || req.user?._id || scan.userId,
          transactionUserName: req.user?.name || req.user?.username || scan.userName,
          transactionTimestamp: scan.serverReceivedAt || new Date(),
          scanSourceStamp: require('../utils/transactionTracking').scanSourceStamp(scan)
        }),
        role: scanRole(req, scan),
        timestamp: scan.serverReceivedAt || new Date(),
        scanTime: scan.serverReceivedAt || new Date(),
        serverReceivedAt: scan.serverReceivedAt || scan.timestamp,
        mobileReceivedTime: scan.mobileReceivedTime || '',
        mobileReceivedTimeUtc: scan.mobileReceivedTimeUtc || '',
        synced: true,
        isSynced: true,
        clientScanId: scan.clientScanId,
        clientSyncKey: scan.clientSyncKey,
        syncKey: scan.syncKey,
        syncStatus: 'synced',
        syncError: '',
        source: normalizeSource(scan.scanSource || scan.source.source || scan.source.scanSource, 'mobile'),
        warnings,
        remarks: warnings.join(', '),
        masterFound: Boolean(master),
        masterMatch: Boolean(master),
        isMasterMatched: Boolean(master)
      };
      const ack = ackMetaFromScan(scan, index + 1);
      insertDocs.push(doc);
      insertMeta.push({ ...ack, scanId: doc.uniqueScanId, uniqueScanId: doc.uniqueScanId, acks: [ack] });
      operations.push({ insertOne: { document: doc } });
      logSync('scan timestamp normalized', {
        scanId: doc.uniqueScanId,
        partNumber: doc.partNumber,
        dealerCode: doc.dealerCode,
        ...dateDebugPayload({
          serverTime: scan.serverReceivedAt || doc.timestamp,
          mobileTime: scan.mobileReceivedTime,
          savedTime: doc.timestamp
        })
      });
      logSync('saved valid scan', { scanId: doc.uniqueScanId, partNumber: doc.partNumber, dealerCode: doc.dealerCode, source: 'sync' });
    }

    let insertedCount = 0;
    const failedOperationIndexes = new Set();
    if (operations.length) {
      logSync('DB insert attempt', {
        collection: Inventory.collection.name,
        recordsCount: operations.length,
        sample: insertDocs.map((doc) => ({
          scanId: doc.uniqueScanId,
          partNumber: doc.partNumber,
          dealerCode: doc.dealerCode,
          qty: doc.qty,
          quantity: doc.quantity,
          syncKey: doc.syncKey
        }))
      });
      try {
        const result = await withDatabaseTransaction(async () => {
          const registeredBins = new Set();
          for (const doc of insertDocs) {
            if (doc.scanType !== 'INWARD' || !doc.binLocation) continue;
            const dealerCode = upper(doc.dealerCode);
            const binCode = upper(doc.binLocation);
            const key = `${dealerCode}:${binCode}`;
            if (registeredBins.has(key)) continue;
            registeredBins.add(key);
            await ensureActiveDealerBin(dealerCode, binCode, {
              // Keep queued manual inward entries recoverable after reconnect;
              // never create arbitrary bins from camera/automatic scans.
              createForInward: isManualEntry(doc),
              reactivateForInward: true
            });
          }
          return Inventory.bulkWrite(operations, { ordered: false });
        });
        insertedCount = result.insertedCount || 0;
        logSync('DB insert success', {
          collection: Inventory.collection.name,
          insertedCount,
          sample: insertDocs.map((doc) => ({ scanId: doc.uniqueScanId, partNumber: doc.partNumber, dealerCode: doc.dealerCode, qty: doc.qty, quantity: doc.quantity }))
        });
      } catch (error) {
        const writeErrors = error.writeErrors || error.result?.result?.writeErrors || [];
        for (const writeError of writeErrors) {
          const opIndex = writeError.index;
          failedOperationIndexes.add(opIndex);
          const doc = insertDocs[opIndex] || {};
          const meta = insertMeta[opIndex] || {};
          const metaAcks = ackList(meta);
          const isDuplicate = writeError.code === 11000;
          let duplicateExisting = null;
          if (isDuplicate) {
            const activeFilter = duplicatePolicy.activeUpiDuplicateFilter(doc);
            duplicateExisting = activeFilter
              ? await Inventory.findOne(activeFilter).sort({ timestamp: 1, createdAt: 1 }).lean()
              : null;
            if (!duplicateExisting) {
              const exactFilter = duplicateQuery(doc);
              duplicateExisting = exactFilter
                ? await Inventory.findOne(exactFilter).sort({ timestamp: 1, createdAt: 1 }).lean()
                : null;
            }
          }
          const failed = {
            row: meta.row || opIndex + 1,
            scanId: doc.uniqueScanId,
            partNumber: doc.partNumber,
            reason: isDuplicate
              ? (duplicateExisting ? duplicatePolicy.duplicateUpiMessage(duplicateExisting) : 'Duplicate exact scan request skipped')
              : writeError.errmsg || writeError.message || 'Insert failed'
          };
          if (isDuplicate) {
            duplicateScanIds.add(doc.uniqueScanId);
            logDuplicateScan(doc, {}, failed.reason).catch(() => undefined);
            logSync('duplicate scan skipped', {
              row: failed.row,
              scanId: doc.uniqueScanId,
              qrFingerprint: doc.qrFingerprint,
              partNumber: doc.partNumber,
              dealerCode: doc.dealerCode,
              reason: failed.reason
            });
            metaAcks.forEach((ack) => logs.push(syncLogFromAck(doc, ack, 'duplicate', failed.reason)));
          } else {
            logSync('DB insert failure', {
              row: failed.row,
              scanId: doc.uniqueScanId,
              partNumber: doc.partNumber,
              dealerCode: doc.dealerCode,
              reason: failed.reason
            });
            failedRows.push(failed);
            errors.push(failed.reason);
            metaAcks.forEach((ack) => logs.push(syncLogFromAck(doc, ack, 'failed', failed.reason)));
          }
        }
        insertedCount = error.result?.insertedCount || error.result?.result?.nInserted || (operations.length - failedOperationIndexes.size);
        if (!writeErrors.length) throw error;
      }
    }
    markBatchPerf('databaseInsertAndDuplicateHandling');

    const insertedScanIds = insertDocs
      .filter((doc, index) => !failedOperationIndexes.has(index) && !existingScanIds.has(doc.uniqueScanId))
      .map((doc) => doc.uniqueScanId);
    const savedScans = insertedScanIds.length
      ? await Inventory.find({ uniqueScanId: { $in: insertedScanIds } }).lean()
      : [];
    const verifiedInsertedCount = savedScans.length;
    if (insertedCount !== verifiedInsertedCount) {
      logSync('DB insert verification mismatch', {
        reportedInsertedCount: insertedCount,
        verifiedInsertedCount,
        insertedScanIds
      });
      insertedCount = verifiedInsertedCount;
    }

    const metaByScanId = new Map(insertMeta.map((meta) => [clean(meta.scanId || meta.uniqueScanId), meta]));
    savedScans.forEach((scan) => {
      logSync('saved scan fields', { category: scan.category || '', partDescription: scan.partDescription || scan.partName || '' });
      logSync('saved PostgreSQL timestamp verified', {
        scanId: scan.uniqueScanId || scan.scanId,
        partNumber: scan.partNumber || scan.part,
        ...dateDebugPayload({
          serverTime: scan.serverReceivedAt || scan.timestamp || scan.createdAt,
          mobileTime: scan.mobileReceivedTime,
          savedTime: scan.timestamp || scan.createdAt
        })
      });
      const meta = metaByScanId.get(clean(scan.uniqueScanId || scan.scanId)) || ackMetaFromScan(scan);
      ackList(meta).forEach((ack) => logs.push(syncLogFromAck(scan, ack, 'inserted', '')));
    });
    await recordPartBinLocationsForScans(savedScans);
    markBatchPerf('partBinProjection');

    const duplicateCount = logs.filter((log) => log.status === 'duplicate').length;
    const failedCount = failedRows.filter((row) => row.status !== 'invalid').length;
    const acceptedCount = insertedCount + duplicateCount;
    const transactionReceivedCount = normalized.length;
    const allRowsRejected = transactionReceivedCount > 0 && acceptedCount === 0 && (failedCount > 0 || invalidCleanedCount > 0);
    const completedAt = new Date();
    logSync('DB batch result', {
      collection: Inventory.collection.name,
      insertedCount,
      verifiedInsertedCount,
      duplicateCount,
      failedCount,
      invalidCleanedCount,
      failedRows
    });

    if (deviceId) {
      const info = serverInfo(req.app.locals.activePort, req.ip || req.socket.remoteAddress, req.protocol, req.get('x-forwarded-host') || req.get('host') || '');
      const deviceUpdate = {
        deviceId,
        deviceName: clean(body.deviceName || 'Scanner Device'),
        model: clean(body.model),
        deviceType: 'mobile',
        approved: true,
        dealerCode,
        dealerName: activeAuditPayload.dealerName,
        auditId: activeAuditPayload.auditId,
        userId: requestUserContext.userId || '',
        loginId: requestUserContext.loginId || '',
        userName: requestUserContext.userName || '',
        staffName: requestUserContext.staffName || '',
        role: requestUserContext.role || '',
        serverUrl: clean(body.serverUrl || info.serverUrl),
        status: 'online',
        lastSeen: completedAt,
        syncStatus: allRowsRejected || failedCount ? 'failed' : 'working',
        appVersion: clean(body.appVersion || body.version),
        batteryPercent: body.batteryPercent ?? body.battery,
        failedCount
      };
      if (!allRowsRejected) deviceUpdate.lastSyncTime = completedAt;
      await Device.findOneAndUpdate(
        { deviceId },
        deviceUpdate,
        { upsert: true, setDefaultsOnInsert: true }
      );
      if (io) io.emit('device:heartbeat', { deviceId, dealerCode, status: 'online', lastSeen: completedAt });
    }

    // The inventory write and device heartbeat are complete. Compute the
    // dashboard summary while realtime notifications are being delivered so
    // this non-essential reporting work does not extend the sync response.
    const summaryPromise = syncSummary(req.app.locals.activePort, dealerCode, req);
    summaryPromise.catch(() => undefined);
    await emitEnterpriseRealtime(io, savedScans);
    const summary = await summaryPromise;
    markBatchPerf('syncSummary');
    const payload = {
      success: !allRowsRejected,
      activeAudit: activeAuditPayload,
      dealerCode: activeAuditPayload.dealerCode,
      dealerName: activeAuditPayload.dealerName,
      auditId: activeAuditPayload.auditId,
      receivedCount: transactionReceivedCount,
      insertedCount,
      startedAt,
      completedAt,
      syncedCount: insertedCount,
      duplicateCount,
      failedCount,
      failedRows,
      invalidCleanedCount,
      dbCollection: Inventory.collection.name,
      insertedRecords: savedScans.map(scanPublicDebug),
      verifiedInsertedCount,
      synced: insertedCount,
      duplicates: duplicateCount,
      failed: failedCount,
      message: allRowsRejected
        ? 'No mobile scans were saved. Please check failed rows and scan data.'
        : (insertedCount ? `Sync completed: ${insertedCount} scan${insertedCount === 1 ? '' : 's'} saved` : duplicateCount ? 'Duplicate scans skipped' : 'Sync completed'),
      messages: [
        allRowsRejected ? 'No mobile scans were saved' : 'Sync completed',
        duplicateCount ? 'Duplicate scans skipped' : '',
        invalidCleanedCount ? 'Invalid records cleaned' : ''
      ].filter(Boolean),
      errors,
      logs,
      verificationResults,
      verificationResult: {
        backendAccepted: !allRowsRejected,
        exactInsertedCount: insertedCount,
        exactDuplicateCount: duplicateCount,
        exactFailedCount: failedCount,
        verifiedInsertedCount,
        fakeSuccessPrevented: allRowsRejected
      },
      diagnostics: {
        failedStage: allRowsRejected ? 'DATABASE INSERTED' : failedCount ? 'SYNC QUEUE ACTIVE' : '',
        recommendedFix: allRowsRejected
          ? 'No records were inserted. Check failedRows and retry after correcting scan data.'
          : failedCount
            ? 'Some records failed. Review failedRows and retry failed queue from Sync Center.'
            : 'Sync workflow healthy.'
      },
      syncBatchId: syncBatchId,
      dateDiagnostics: dateDebugPayload({ serverTime: startedAt, mobileTime: incomingRaw[0] ? mobileTimestamp(incomingRaw[0]) : '', savedTime: completedAt }),
      ...summary
    };

    await SyncLog.create({
      deviceId,
      dealerCode,
      batchId: syncBatchId,
      auditId: activeAuditPayload.auditId,
      route: req.originalUrl,
      status: allRowsRejected ? 'failed' : failedCount ? 'partial' : 'success',
      receivedCount: transactionReceivedCount,
      insertedCount,
      duplicateCount,
      failedCount,
      invalidCleanedCount,
      message: payload.message,
      diagnostics: payload.diagnostics,
      logs
    }).catch((error) => logSync('sync log write failed', { message: error.message }));

    if (io) {
      io.emit('sync:completed', payload);
      io.emit('syncData', payload);
      logSync('socket broadcast success', { events: ['sync:completed', 'syncData'], insertedCount, duplicateCount, failedCount, deviceId });
    }
    logSync('success response', { insertedCount, duplicateCount, failedCount, totalSynced: payload.totalSynced, deviceId });
    markBatchPerf('responseLogging');
    logBatchPerf('completed');
    return res.status(allRowsRejected ? 422 : 200).json(payload);
  } catch (error) {
    const payload = { success: false, startedAt, failedAt: new Date(), message: error.message };
    logSync('failure response', { message: error.message, stack: error.stack });
    if (io) io.emit('sync:failed', payload);
    return res.status(500).json(payload);
  }
}

router.post('/push', auth.requireAuth, pushHandler);
router.post('/mobile', auth.requireAuth, pushHandler);

router.get('/status', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = auth.normalizeAccessCode(req.query.activeDealerId || req.query.dealerId || req.query.dealerCode || '');
    if (req.user && dealerCode) {
      const access = await auth.validateUserDealerAccess(req.user, dealerCode);
      if (!access.allowed) return res.status(403).json({ success: false, message: 'Unauthorized dealer access', requestedDealer: access.requestedDealer });
    }
    const [summary, lastLog] = await Promise.all([
      syncSummary(req.app.locals.activePort, dealerCode, req),
      SyncLog.findOne(dealerCode ? { dealerCode } : {}).sort({ createdAt: -1 }).lean()
    ]);
    res.json({ success: true, ...summary, syncEngineStatus: 'running', lastApiResponse: lastLog || null });
  } catch (error) {
    res.status(500).json({ success: false, serverStatus: 'online', databaseStatus: 'offline', postgresStatus: 'offline', db: 'disconnected', message: error.message });
  }
});

router.get('/logs', auth.requireAuth, async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit || 100), 500);
    const filter = {};
    if (req.query.deviceId) filter.deviceId = clean(req.query.deviceId);
    if (req.query.dealerCode) filter.dealerCode = upper(req.query.dealerCode);
    const logs = await SyncLog.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
    res.json({ success: true, count: logs.length, logs });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/pending', auth.requireAuth, async (req, res) => {
  try {
    const records = await Inventory.find({ dealerCode: req.activeDealerId, $and: [nonVerificationScanClause()], $or: [{ syncStatus: 'pending' }, { syncStatus: 'failed' }, { isSynced: false }] })
      .sort({ createdAt: 1 })
      .limit(500)
      .lean();
    res.json({ success: true, records, count: records.length });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/debug/latest', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit || 25), 100);
    const dealerCode = upper(req.query.dealerCode);
    const auditId = clean(req.query.auditId);
    const filter = {};
    if (dealerCode) filter.dealerCode = dealerCode;
    if (auditId) filter.auditId = auditId;
    filter.$and = (filter.$and || []).concat([nonVerificationScanClause()]);
    const [totalRecords, syncedRecords, latestRecords] = await Promise.all([
      Inventory.countDocuments(filter),
      Inventory.countDocuments({ ...filter, $or: [{ syncStatus: 'synced' }, { synced: true }, { isSynced: true }] }),
      Inventory.find(filter).sort({ timestamp: -1, createdAt: -1 }).limit(limit).lean()
    ]);
    return res.json({
      success: true,
      collection: Inventory.collection.name,
      filter,
      totalRecords,
      syncedRecords,
      latestRecords: latestRecords.map(scanPublicDebug)
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/retry', auth.requireAuth, async (req, res) => {
  req.body.records = Array.isArray(req.body.records) ? req.body.records : [];
  return pushHandler(req, res);
});

router.pushHandler = pushHandler;
router.syncSummary = syncSummary;
router.normalizeScan = normalizeScan;
router.applyMasterDefaultScanQuantity = applyMasterDefaultScanQuantity;
router.saveNormalizedScan = saveNormalizedScan;
router.emitEnterpriseRealtime = emitEnterpriseRealtime;
router.mapWithConcurrency = mapWithConcurrency;

module.exports = router;
