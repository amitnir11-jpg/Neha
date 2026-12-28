const crypto = require('crypto');
const Inventory = require('../models/Inventory');
const { PartBinLocation } = require('../models/registry');
const { normalizeBinLocation, movementQty } = require('../utils/smartBinSuggestion');
const { normalizePartNumber } = require('../utils/normalize');
const { invalidateCache } = require('../utils/safeCache');
const { activeStockTransaction, stockMovementBin, stockMovementQuantity } = require('../utils/stockQuantity');

function clean(value) {
  return String(value === undefined || value === null ? '' : value).trim();
}

function upper(value) {
  return clean(value).toUpperCase();
}

function numberValue(value, fallback = 0) {
  const parsed = Number(String(value === undefined || value === null || value === '' ? fallback : value).replace(/,/g, '').trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizePartBinScope(input = {}) {
  const dealerCode = upper(input.dealerCode || input.dealer || '');
  const auditId = clean(input.auditId || input.audit || '');
  const partNumber = normalizePartNumber(input.partNumber || input.part || input.normalizedPartNumber || '');
  const currentBin = normalizeBinLocation(input.binLocation || input.bin || input.currentBin || '');
  return { dealerCode, auditId, partNumber, currentBin };
}

function scopeFilter(scope = {}) {
  const normalized = normalizePartBinScope(scope);
  const filter = {};
  if (normalized.dealerCode) filter.dealerCode = normalized.dealerCode;
  if (normalized.auditId) filter.auditId = normalized.auditId;
  if (normalized.partNumber) {
    filter.$and = (filter.$and || []).concat([{
      $or: [
        { normalizedPartNumber: normalized.partNumber },
        { partNumber: normalized.partNumber }
      ]
    }]);
  }
  return filter;
}

function rowId(scope = {}, binLocation = '') {
  const normalized = normalizePartBinScope(scope);
  const raw = [
    normalized.dealerCode,
    normalized.auditId,
    normalized.partNumber,
    normalizeBinLocation(binLocation)
  ].join('|');
  return `PBL-${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 24)}`;
}

function sortLocationRows(rows = []) {
  return rows.slice().sort((a, b) => {
    const qtyDiff = Number(b.quantity || 0) - Number(a.quantity || 0);
    if (qtyDiff) return qtyDiff;
    const timeA = new Date(a.lastScanDate || a.createdDate || a.updatedAt || 0).getTime();
    const timeB = new Date(b.lastScanDate || b.createdDate || b.updatedAt || 0).getTime();
    if (timeA !== timeB) return timeB - timeA;
    return String(a.binLocation || '').localeCompare(String(b.binLocation || ''), undefined, { numeric: true, sensitivity: 'base' });
  });
}

function normalizeLocationType(value, isPrimary = false) {
  const text = upper(value);
  if (isPrimary) return 'PRIMARY';
  return text === 'PRIMARY' ? 'PRIMARY' : 'SECONDARY';
}

async function queryPartBinLocationRows(scope = {}) {
  try {
    return await PartBinLocation.find(scopeFilter(scope)).lean();
  } catch (error) {
    return [];
  }
}

async function queryInventoryRows(scope = {}) {
  const normalized = normalizePartBinScope(scope);
  if (!normalized.dealerCode || !normalized.auditId || !normalized.partNumber) return [];
  const filter = {
    dealerCode: normalized.dealerCode,
    auditId: normalized.auditId,
    isDeleted: { $ne: true },
    isDuplicate: { $ne: true },
    deletedAt: null,
    syncStatus: { $nin: ['duplicate', 'rejected', 'failed', 'deleted'] },
    $and: [
      {
        $or: [
          { normalizedPartNumber: normalized.partNumber },
          { partNumber: normalized.partNumber },
          { part: normalized.partNumber }
        ]
      },
      {
        $or: [
          { binLocation: { $nin: [null, ''] } },
          { bin: { $nin: [null, ''] } }
        ]
      }
    ]
  };

  try {
    return await Inventory.find(filter)
      .select('dealerCode auditId partNumber normalizedPartNumber partDescription partName binLocation bin currentBin sourceBin stockDeductedFromBin returnedToBin scanType movementType type qty quantity timestamp scanTime createdAt updatedAt lastManualMergedAt userName loginId username staffName smartBinDecisionBy reason remarks smartBinReason smartBinDecisionReason deletedAt isDeleted isDuplicate isReversed reversedAt syncStatus scanStatus status fittedStatus')
      .sort({ timestamp: 1, createdAt: 1, _id: 1 })
      .lean();
  } catch (error) {
    return [];
  }
}

// PartBinLocation is a derived smart-bin projection. Build it with the same
// movement and source-bin rules as the inventory ledger so a deleted, outward,
// fitted, or damaged scan can never leave a phantom quantity in the popup.
function activeInventoryBinGroups(rows = []) {
  const groups = new Map();
  for (const scan of rows) {
    if (!activeStockTransaction(scan)) continue;
    const partNumber = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part || '');
    const binLocation = normalizeBinLocation(stockMovementBin(scan));
    const quantity = stockMovementQuantity(scan);
    if (!partNumber || !binLocation || !quantity) continue;
    const key = `${partNumber}::${binLocation}`;
    const current = groups.get(key) || {
      dealerCode: upper(scan.dealerCode),
      auditId: clean(scan.auditId),
      partNumber,
      partDescription: clean(scan.partDescription || scan.partName || ''),
      binLocation,
      qty: 0,
      lastScanTime: '',
      lastScannedBy: '',
      reason: ''
    };
    current.qty += quantity;
    const currentTime = new Date(current.lastScanTime || 0).getTime();
    const scanTime = new Date(scan.lastManualMergedAt || scan.timestamp || scan.scanTime || scan.createdAt || scan.updatedAt || 0).getTime();
    if (scanTime >= currentTime) {
      current.lastScanTime = Number.isFinite(scanTime) && scanTime > 0 ? new Date(scanTime).toISOString() : current.lastScanTime;
      current.lastScannedBy = clean(scan.smartBinDecisionBy || scan.userName || scan.staffName || scan.loginId || scan.username || current.lastScannedBy);
      current.reason = clean(scan.smartBinReason || scan.smartBinDecisionReason || scan.reason || scan.remarks || current.reason);
    }
    groups.set(key, current);
  }
  return Array.from(groups.values()).filter((row) => row.qty > 0);
}

function rowFromGroup(group = {}, scope = {}, existing = null) {
  const normalized = normalizePartBinScope(scope);
  const binLocation = normalizeBinLocation(group.binLocation || group.bin || existing?.binLocation || '');
  const createdBy = clean(existing?.createdBy || group.lastScannedBy || '');
  const createdDate = existing?.createdDate || group.lastScanTime || existing?.createdAt || new Date();
  const lastScanDate = group.lastScanTime || existing?.lastScanDate || createdDate;
  const quantity = Math.max(0, numberValue(group.qty || group.quantity || existing?.quantity || 0, 0));

  return {
    id: existing?.id || existing?._id || rowId(normalized, binLocation),
    dealerCode: normalized.dealerCode,
    auditId: normalized.auditId,
    partNumber: normalized.partNumber,
    normalizedPartNumber: normalized.partNumber,
    binLocation,
    quantity,
    locationType: normalizeLocationType(existing?.locationType || group.locationType, false),
    createdBy,
    createdDate,
    reason: clean(group.reason || existing?.reason || ''),
    lastScanDate
  };
}

async function rebuildPartBinLocations(scope = {}) {
  const normalized = normalizePartBinScope(scope);
  if (!normalized.dealerCode || !normalized.auditId || !normalized.partNumber) return [];

  const inventoryRows = await queryInventoryRows(normalized);
  const existingRows = await queryPartBinLocationRows(normalized);
  const existingByBin = new Map(existingRows.map((row) => [normalizeBinLocation(row.binLocation), row]));
  const groups = activeInventoryBinGroups(inventoryRows).filter((row) => normalizePartBinScope(row).partNumber === normalized.partNumber);
  const nextRows = groups
    .map((group) => rowFromGroup(group, normalized, existingByBin.get(normalizeBinLocation(group.binLocation))))
    .filter((row) => row.binLocation && row.quantity > 0);
  const fallbackRows = sortLocationRows(nextRows).map((row, index) => ({
    ...row,
    locationType: index === 0 ? 'PRIMARY' : 'SECONDARY'
  }));

  const activeBins = new Set(nextRows.map((row) => row.binLocation));
  const staleIds = existingRows
    .filter((row) => !activeBins.has(normalizeBinLocation(row.binLocation)))
    .map((row) => row.id || row._id)
    .filter(Boolean);

  if (staleIds.length) {
    try {
      await PartBinLocation.deleteMany({ _id: { $in: staleIds } });
    } catch (error) {
      // Best-effort clean-up. If the table is unavailable we still keep the scan path working.
    }
  }

  for (const [index, row] of sortLocationRows(nextRows).entries()) {
    const locationType = index === 0 ? 'PRIMARY' : 'SECONDARY';
    const payload = {
      ...row,
      locationType
    };
    try {
      await PartBinLocation.findOneAndUpdate(
        { _id: row.id },
        {
          $set: payload,
          $setOnInsert: {
            createdBy: row.createdBy || '',
            createdDate: row.createdDate || new Date(),
            reason: row.reason || ''
          }
        },
        { upsert: true, new: true }
      );
    } catch (error) {
      // If the table is not ready yet, fall back to inventory-derived suggestions.
    }
  }

  const finalRows = sortLocationRows(await queryPartBinLocationRows(normalized));
  if (!finalRows.length && fallbackRows.length) {
    invalidateCache({ tags: ['smart-bin'], scope: { dealerCode: normalized.dealerCode, auditId: normalized.auditId } });
    return fallbackRows;
  }
  for (const [index, row] of finalRows.entries()) {
    const expectedType = index === 0 ? 'PRIMARY' : 'SECONDARY';
    if (normalizeLocationType(row.locationType) === expectedType) continue;
    try {
      await PartBinLocation.findOneAndUpdate(
        { _id: row.id || row._id },
        { $set: { locationType: expectedType } },
        { new: true }
      );
      row.locationType = expectedType;
    } catch (error) {
      // Ignore ranking update failures and keep the scan flow fast.
    }
  }

  invalidateCache({ tags: ['smart-bin'], scope: { dealerCode: normalized.dealerCode, auditId: normalized.auditId } });
  const refreshedRows = sortLocationRows(await queryPartBinLocationRows(normalized));
  return refreshedRows.length ? refreshedRows : fallbackRows;
}

async function rebuildPartBinLocationsForAudit(scope = {}) {
  const normalized = normalizePartBinScope(scope);
  if (!normalized.dealerCode || !normalized.auditId) return [];
  const inventoryRows = await Inventory.find({
    dealerCode: normalized.dealerCode,
    auditId: normalized.auditId,
    isDeleted: { $ne: true },
    isDuplicate: { $ne: true },
    deletedAt: null,
    syncStatus: { $nin: ['duplicate', 'rejected', 'failed', 'deleted'] }
  }).select('dealerCode auditId partNumber normalizedPartNumber partDescription partName binLocation bin currentBin sourceBin stockDeductedFromBin returnedToBin scanType movementType type qty quantity timestamp scanTime createdAt updatedAt lastManualMergedAt userName loginId username staffName smartBinDecisionBy reason remarks smartBinReason smartBinDecisionReason deletedAt isDeleted isDuplicate isReversed reversedAt syncStatus scanStatus status fittedStatus')
    .sort({ timestamp: 1, createdAt: 1, _id: 1 }).lean();
  const existingRows = await PartBinLocation.find({ dealerCode: normalized.dealerCode, auditId: normalized.auditId }).lean();
  const existingByKey = new Map(existingRows.map((row) => [
    `${normalizePartNumber(row.normalizedPartNumber || row.partNumber)}|${normalizeBinLocation(row.binLocation)}`,
    row
  ]));
  const groupedByPart = new Map();
  activeInventoryBinGroups(inventoryRows).forEach((group) => {
    const partNumber = normalizePartNumber(group.partNumber);
    if (!partNumber) return;
    if (!groupedByPart.has(partNumber)) groupedByPart.set(partNumber, []);
    groupedByPart.get(partNumber).push(group);
  });
  const nextRows = [];
  groupedByPart.forEach((groups, partNumber) => {
    const partScope = { dealerCode: normalized.dealerCode, auditId: normalized.auditId, partNumber };
    const rows = groups.map((group) => rowFromGroup(
      group,
      partScope,
      existingByKey.get(`${partNumber}|${normalizeBinLocation(group.binLocation)}`)
    ));
    sortLocationRows(rows).forEach((row, index) => nextRows.push({
      ...row,
      locationType: index === 0 ? 'PRIMARY' : 'SECONDARY'
    }));
  });
  const { withDatabaseTransaction } = require('./prisma');
  await withDatabaseTransaction(async () => {
    await PartBinLocation.deleteMany({ dealerCode: normalized.dealerCode, auditId: normalized.auditId });
    await PartBinLocation.bulkSaveById(nextRows, { batchSize: 100, timeout: 120000 });
  }, { timeout: 120000 });
  invalidateCache({ tags: ['smart-bin'], scope: { dealerCode: normalized.dealerCode, auditId: normalized.auditId } });
  return nextRows;
}

async function ensurePartBinLocations(scope = {}, options = {}) {
  const normalized = normalizePartBinScope(scope);
  if (!normalized.dealerCode || !normalized.auditId || !normalized.partNumber) return [];
  if (options.refresh) return rebuildPartBinLocations(normalized);
  const rows = sortLocationRows(await queryPartBinLocationRows(normalized));
  if (rows.length) return rows;
  return rebuildPartBinLocations(normalized);
}

function buildSuggestionPayload(rows = [], scope = {}, settings = {}) {
  const normalized = normalizePartBinScope(scope);
  const currentBin = normalized.currentBin;
  const existingBins = sortLocationRows(rows)
    .filter((row) => Number(row.quantity || 0) > 0)
    .map((row) => ({
      binLocation: normalizeBinLocation(row.binLocation),
      qty: Number(row.quantity || 0),
      locationType: normalizeLocationType(row.locationType, row.locationType === 'PRIMARY'),
      createdBy: clean(row.createdBy || ''),
      createdDate: row.createdDate || '',
      lastScanDate: row.lastScanDate || '',
      reason: clean(row.reason || '')
    }))
    .filter((row) => row.binLocation);

  const primaryBin = existingBins[0] ? existingBins[0].binLocation : currentBin;
  const lastBin = existingBins.slice().sort((a, b) =>
    new Date(b.lastScanDate || b.createdDate || 0) - new Date(a.lastScanDate || a.createdDate || 0))[0]?.binLocation || '';
  const existingBin = scope.promptOnLastBin ? lastBin || primaryBin || currentBin : primaryBin || currentBin;
  const newBin = currentBin;
  const secondaryBins = existingBins.slice(1).map((row) => row.binLocation);
  const sameBinExists = Boolean(newBin && existingBins.some((row) => row.binLocation === newBin));
  const allowMultipleLocations = settings.allowMultipleLocations === undefined ? true : Boolean(settings.allowMultipleLocations);
  const maxAllowedLocationsPerPart = Math.max(1, Number(settings.maxAllowedLocationsPerPart || 3) || 3);
  const locationLimitReached = existingBins.length >= maxAllowedLocationsPerPart;
  const canAddNewLocation = allowMultipleLocations && !locationLimitReached;
  const canContinueCurrent = allowMultipleLocations && !locationLimitReached;
  const shouldPrompt = Boolean(existingBins.length > 0 && newBin
    && (scope.promptOnLastBin ? existingBin !== newBin : !sameBinExists));
  const partDescription = clean(existingBins[0] ? existingBins[0].partDescription : '');
  const promptTitle = 'PART ALREADY AVAILABLE IN OTHER BIN';
  const existingBinText = existingBins.length > 1
    ? existingBins.map((row) => row.binLocation).join(', ')
    : existingBin || '-';
  const message = scope.promptOnLastBin
    ? `PART ${normalized.partNumber || '-'} WAS LAST SAVED IN BIN ${existingBin || '-'}\n\nSave in the same bin ${existingBin || '-'} or the different bin ${newBin || '-'}?`
    : `PART ${normalized.partNumber || '-'} IS AVAILABLE IN BIN ${existingBinText || '-'}\n\nWill you continue scanning in ${existingBinText || '-'} or continue with ${newBin || 'this bin'}?`;

  return {
    dealerCode: normalized.dealerCode,
    auditId: normalized.auditId,
    partNumber: normalized.partNumber,
    currentBin,
    existingBin,
    lastBin,
    promptOnLastBin: Boolean(scope.promptOnLastBin),
    newBin,
    primaryBin,
    primaryLocation: primaryBin,
    secondaryBins,
    existingBins,
    existingBinCount: existingBins.length,
    totalQty: existingBins.reduce((sum, row) => sum + Number(row.qty || 0), 0),
    suggestedBin: scope.promptOnLastBin ? existingBin : primaryBin || currentBin,
    sameBinExists,
    shouldPrompt,
    canUseExisting: Boolean(existingBins.length),
    canAddNewLocation,
    canContinueCurrent,
    locationLimitReached,
    allowMultipleLocations,
    maxAllowedLocationsPerPart,
    reasonRequired: Boolean(settings.requireReason),
    promptTitle,
    partDescription,
    message
  };
}

async function getSmartBinSuggestion(input = {}, options = {}) {
  const scope = normalizePartBinScope(input);
  if (!scope.dealerCode || !scope.auditId || !scope.partNumber || !scope.currentBin) {
    return {
      ...scope,
      suggestedBin: scope.currentBin,
      existingBins: [],
      existingBinCount: 0,
      totalQty: 0,
      primaryBin: scope.currentBin,
      primaryLocation: scope.currentBin,
      secondaryBins: [],
      sameBinExists: false,
      shouldPrompt: false,
      canUseExisting: false,
      canAddNewLocation: true,
      canContinueCurrent: true,
      locationLimitReached: false,
      allowMultipleLocations: true,
      maxAllowedLocationsPerPart: 3,
      reasonRequired: true,
      message: ''
    };
  }

  // The per-part/bin projection is maintained after committed inventory scans.
  // Read it directly for the common path; only a missing projection rebuilds
  // from this part's ledger rows. CentralBinService.list recalculates every
  // part for the dealer and made a manual save wait several seconds here.
  const rows = await ensurePartBinLocations(scope);
  return buildSuggestionPayload(rows, { ...scope, promptOnLastBin: options.promptOnLastBin === true }, options.settings || {});
}

async function recordPartBinLocationFromScan(scan = {}, options = {}) {
  const scope = normalizePartBinScope(scan);
  if (!scope.dealerCode || !scope.auditId || !scope.partNumber) return [];
  if (!scope.currentBin && !normalizeBinLocation(options.binLocation || '')) return [];

  const refreshScope = {
    dealerCode: scope.dealerCode,
    auditId: scope.auditId,
    partNumber: scope.partNumber
  };
  if (options.incremental) {
    const existingRows = await queryPartBinLocationRows(refreshScope);
    // Bootstrap a missing projection from history once. Later new scans can
    // update just their bin instead of rereading every historical scan.
    if (!existingRows.length && !options.projectionKnown) return rebuildPartBinLocations(refreshScope);

    const delta = movementQty(scan);
    if (!delta) return sortLocationRows(existingRows);
    const binLocation = scope.currentBin;
    const id = rowId(refreshScope, binLocation);
    const actor = clean(scan.smartBinDecisionBy || scan.userName || scan.staffName || scan.loginId || scan.userId || '');
    const scanAt = scan.timestamp || scan.scanTime || scan.createdAt || new Date();
    const reason = clean(scan.smartBinReason || scan.smartBinDecisionReason || scan.reason || scan.remarks || scan.comment || scan.comments || '');
    const update = {
      $inc: { quantity: delta },
      $set: {
        dealerCode: scope.dealerCode,
        auditId: scope.auditId,
        partNumber: scope.partNumber,
        normalizedPartNumber: scope.partNumber,
        binLocation,
        lastScanDate: scanAt,
        ...(reason ? { reason } : {})
      },
      $setOnInsert: {
        createdBy: actor,
        createdDate: scanAt,
        locationType: 'SECONDARY'
      }
    };
    const isPositiveScanInOnlyKnownBin = delta > 0
      && existingRows.length === 1
      && normalizeBinLocation(existingRows[0].binLocation) === binLocation;
    if (isPositiveScanInOnlyKnownBin) update.$set.locationType = 'PRIMARY';
    try {
      await PartBinLocation.updateOne({ _id: id }, update, { upsert: true });
    } catch (error) {
      // A simultaneous first scan can win the upsert race. Apply this scan's
      // quantity change to the row it created rather than losing the update.
      if (!/unique|duplicate/i.test(String(error.message || ''))) throw error;
      await PartBinLocation.updateOne({ _id: id }, update);
    }

    if (isPositiveScanInOnlyKnownBin) {
      invalidateCache({ tags: ['smart-bin'], scope: { dealerCode: scope.dealerCode, auditId: scope.auditId } });
      return [{
        ...existingRows[0],
        quantity: numberValue(existingRows[0].quantity, 0) + delta,
        lastScanDate: scanAt,
        locationType: 'PRIMARY'
      }];
    }

    if (delta < 0) {
      const currentRow = await PartBinLocation.findById(id).lean();
      if (currentRow && Number(currentRow.quantity || 0) <= 0) {
        await PartBinLocation.deleteOne({ _id: id });
      }
    }
    const refreshedRows = await queryPartBinLocationRows(refreshScope);
    const rankedRows = sortLocationRows(refreshedRows);
    await Promise.all(rankedRows.map((row, index) => {
      const locationType = index === 0 ? 'PRIMARY' : 'SECONDARY';
      if (row.locationType === locationType) return Promise.resolve();
      return PartBinLocation.updateOne(
        { _id: row.id || row._id },
        { $set: { locationType } }
      );
    }));
    invalidateCache({ tags: ['smart-bin'], scope: { dealerCode: scope.dealerCode, auditId: scope.auditId } });
    // rankedRows already contains the values written above. Avoid a second
    // read of the same projection rows on every committed scan.
    return rankedRows.map((row, index) => ({
      ...row,
      locationType: index === 0 ? 'PRIMARY' : 'SECONDARY'
    }));
  }
  const rows = await rebuildPartBinLocations(refreshScope);
  return rows;
}

async function recordPartBinLocationsForScans(scans = []) {
  const scopes = new Map();
  for (const scan of scans) {
    const scope = normalizePartBinScope(scan);
    if (!scope.dealerCode || !scope.auditId || !scope.partNumber || !scope.currentBin) continue;
    const key = [scope.dealerCode, scope.auditId, scope.partNumber].join('|');
    if (!scopes.has(key)) scopes.set(key, { scope, scans: [] });
    scopes.get(key).scans.push(scan);
  }
  await Promise.all(Array.from(scopes.values(), async ({ scope, scans: partScans }) => {
    try {
      const existingRows = await queryPartBinLocationRows(scope);
      if (!existingRows.length) {
        // The rebuild sees every row from this already-inserted batch, so do
        // not apply the batch deltas again afterwards.
        await rebuildPartBinLocations(scope);
        return;
      }
      partScans.sort((a, b) => {
        const timeA = new Date(a.timestamp || a.scanTime || a.createdAt || 0).getTime();
        const timeB = new Date(b.timestamp || b.scanTime || b.createdAt || 0).getTime();
        return timeA - timeB;
      });
      for (const scan of partScans) {
        await recordPartBinLocationFromScan(scan, { incremental: true, projectionKnown: true });
      }
    } catch (_) {
      // Scan persistence has already succeeded; projection maintenance remains
      // best effort, matching the existing sync behavior.
    }
  }));
}

module.exports = {
  activeInventoryBinGroups,
  buildSuggestionPayload,
  ensurePartBinLocations,
  getSmartBinSuggestion,
  normalizePartBinScope,
  recordPartBinLocationFromScan,
  recordPartBinLocationsForScans,
  rebuildPartBinLocations,
  rebuildPartBinLocationsForAudit,
  sortLocationRows
};
