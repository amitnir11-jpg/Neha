const Inventory = require('../models/Inventory');
const ScanAuditLog = require('../models/ScanAuditLog');
const AuditLog = require('../models/AuditLog');
const BinTransferHistory = require('../models/BinTransferHistory');
const { assertScanModificationAccess } = require('../utils/scanModificationAccess');
const { activeInventoryValue, remainingQtyValue, upiCodeValue } = require('../utils/inventoryMovementState');
const { stockMovementType, stockMovementBin, activeStockTransaction } = require('../utils/stockQuantity');
const { invalidateCache } = require('../utils/safeCache');
const { inDatabaseTransaction, withDatabaseTransaction, afterDatabaseCommit } = require('./prisma');

function clean(value) {
  return String(value === undefined || value === null ? '' : value).trim();
}

function clone(value) {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value));
}

function adminError(message = 'Admin permission required.') {
  const error = new Error(message);
  error.status = 403;
  return error;
}

function assertAdmin(req) {
  if (!req || !req.user || String(req.user.role || '').toLowerCase() !== 'admin') throw adminError();
}

function requireReason(body = {}) {
  const reason = clean(body.reason);
  const remarks = clean(body.remarks);
  if (!reason) {
    const error = new Error('A reason is required for every scan modification.');
    error.status = 400;
    throw error;
  }
  if (reason.toLowerCase() === 'other' && !remarks) {
    const error = new Error('Remarks are required when the reason is Other.');
    error.status = 400;
    throw error;
  }
  return { reason, remarks };
}

function modificationBody(req, options = {}) {
  const body = { ...((req && req.body) || {}) };
  ['reason', 'remarks'].forEach((field) => {
    if (options[field] !== undefined) body[field] = options[field];
  });
  return body;
}

function actorFromRequest(req = {}) {
  const user = req.user || {};
  return {
    userId: clean(user.id || user._id),
    username: clean(user.username || user.loginId).toLowerCase(),
    name: clean(user.name),
    role: clean(user.role).toLowerCase() || 'admin'
  };
}

function actorFields(actor, modifiedAt) {
  return {
    lastModifiedBy: actor.userId || actor.username || actor.name,
    lastModifiedByUsername: actor.username,
    lastModifiedByName: actor.name,
    lastModifiedByRole: actor.role,
    lastModifiedAt: modifiedAt,
    updatedAt: modifiedAt
  };
}

function updateWithActor(update, fields) {
  if (Array.isArray(update)) return update.concat([{ $set: fields }]);
  const hasOperators = Object.keys(update || {}).some((key) => key.startsWith('$'));
  if (!hasOperators) return { $set: { ...(update || {}), ...fields } };
  return { ...(update || {}), $set: { ...((update && update.$set) || {}), ...fields } };
}

function scanIdentifier(row = {}) {
  return clean(row.uniqueScanId || row.scanId || row.id || row._id);
}

function scanIdFilter(scanId) {
  const value = clean(scanId);
  return {
    $or: [
      { _id: value },
      { id: value },
      { uniqueScanId: value },
      { scanId: value },
      { syncKey: value },
      { clientScanId: value }
    ]
  };
}

function auditPayload(action, before, after, req, reason, remarks) {
  const actor = actorFromRequest(req);
  return {
    ...require('../utils/transactionTracking').transactionTracking({ ...after,
      transactionUserId: actor.userId, transactionUserName: actor.name || actor.username,
      transactionTimestamp: new Date(), scanSourceStamp: require('../utils/transactionTracking').scanSourceStamp(req.body || {})
    }),
    action: String(action || 'UPDATE').toUpperCase(),
    scanId: scanIdentifier(after || before),
    dealerCode: clean((after || before || {}).dealerCode).toUpperCase(),
    dealerName: clean((after || before || {}).dealerName),
    partNumber: clean((after || before || {}).partNumber || (after || before || {}).part).toUpperCase(),
    performedByUserId: actor.userId,
    performedByUsername: actor.username,
    performedByName: actor.name,
    performedByRole: actor.role,
    reason,
    remarks: remarks || '',
    oldData: clone(before),
    newData: clone(after),
    timestamp: new Date(),
    ipAddress: clean(req?.ip || req?.headers?.['x-forwarded-for']),
    deviceId: clean(req?.body?.deviceId || req?.headers?.['x-device-id'] || (after || before || {}).deviceId),
    userAgent: clean(req?.headers?.['user-agent'])
  };
}

function invalidatedScope(row = {}) {
  return {
    dealerCode: row.dealerCode || '',
    auditId: row.auditId || ''
  };
}

function invalidateScanCaches(rows = []) {
  const scopes = rows.length ? rows : [{}];
  scopes.forEach((row) => invalidateCache({
    tags: ['scan', 'scans', 'inventory', 'dashboard', 'report', 'reports', 'reconciliation', 'mobile', 'stock'],
    scope: invalidatedScope(row)
  }));
}

async function refreshPartBinProjections(rows = []) {
  // PartBinLocation is a disposable projection used by the scan popup. It is
  // intentionally refreshed from the committed inventory ledger after a
  // delete or restore; Bin Master locations and scan-history rows are never
  // removed by this repair.
  const { rebuildPartBinLocations } = require('./PartBinLocationService');
  const scopes = new Map();
  rows.forEach((row) => {
    const dealerCode = clean(row.dealerCode).toUpperCase();
    const auditId = clean(row.auditId);
    const partNumber = clean(row.normalizedPartNumber || row.partNumber || row.part).toUpperCase();
    if (dealerCode && auditId && partNumber) scopes.set(`${dealerCode}|${auditId}|${partNumber}`, { dealerCode, auditId, partNumber });
  });
  await Promise.all(Array.from(scopes.values(), (scope) => rebuildPartBinLocations(scope).catch(() => undefined)));
}

async function syncAffectedBinActivity(rows = []) {
  const { syncBinsWithCurrentStock } = require('./DealerBinService');
  const scopes = new Map();
  rows.forEach((row) => {
    const dealerCode = clean(row.dealerCode).toUpperCase();
    const binCode = stockMovementBin(row);
    if (dealerCode && binCode) {
      const key = `${dealerCode}|${binCode}`;
      scopes.set(key, { dealerCode, binCode });
    }
  });
  const grouped = new Map();
  scopes.forEach(({ dealerCode, binCode }) => {
    if (!grouped.has(dealerCode)) grouped.set(dealerCode, []);
    grouped.get(dealerCode).push(binCode);
  });
  await Promise.all(Array.from(grouped, ([dealerCode, binCodes]) => syncBinsWithCurrentStock(dealerCode, binCodes)));
}

function emitScanMutation(req, event, payload, rows = []) {
  if (!req?.io || typeof req.io.emit !== 'function') return;
  req.io.emit(event, payload);
  req.io.emit('stats:update');
  req.io.emit('reports:update', payload);
  req.io.emit('inventory:update', payload);
  rows.forEach((row) => req.io.emit('scan:modified', { ...payload, dealerCode: row.dealerCode || '', auditId: row.auditId || '' }));
}

async function findInwardDependencies(scan, rowsBeingDeleted = []) {
  if (!['INWARD', 'AUDIT', 'FITTED_RETURN'].includes(stockMovementType(scan))) return [];
  const dealerCode = clean(scan.dealerCode).toUpperCase();
  const auditId = clean(scan.auditId);
  const partNumber = clean(scan.normalizedPartNumber || scan.partNumber || scan.part).toUpperCase().replace(/\s+/g, '');
  const upi = upiCodeValue(scan);
  const bin = stockMovementBin(scan);
  if (!dealerCode || !auditId || !partNumber || !bin) return [];
  const scanTime = new Date(scan.timestamp || scan.createdAt || 0).getTime();
  const deletingIds = new Set(rowsBeingDeleted.map((row) => clean(row._id || row.id)));
  const identityClause = upi ? [{ upiCode: upi }, { upiNo: upi }, { upiId: upi }, { globalUpiKey: upi }] : [];
  const [partRows, transfers] = await Promise.all([
    Inventory.find({ dealerCode, auditId, isDeleted: { $ne: true }, deletedAt: null,
      $or: [{ normalizedPartNumber: partNumber }, { partNumber }, { part: partNumber }, ...identityClause] }).lean(),
    BinTransferHistory.find({ dealerCode, auditId, partNumber }).lean()
  ]);
  const laterMovements = partRows.filter((row) => {
    if (deletingIds.has(clean(row._id || row.id)) || !activeStockTransaction(row)) return false;
    const type = stockMovementType(row);
    const time = new Date(row.timestamp || row.createdAt || 0).getTime();
    const sameUpi = upi && upiCodeValue(row) === upi;
    return ['OUTWARD', 'FITTED', 'DAMAGE'].includes(type) && (sameUpi || stockMovementBin(row) === bin) && time >= scanTime;
  });
  const scanId = scanIdentifier(scan);
  const relatedTransfers = transfers.filter((transfer) => {
    // Generic PostgreSQL-backed log models keep transfer-only fields in `data`;
    // inspect that payload as well as legacy flattened Mongo-style rows.
    const details = transfer.data && typeof transfer.data === 'object' ? transfer.data : {};
    const time = new Date(transfer.transferredAt || details.transferredAt || transfer.timestamp || transfer.createdAt || 0).getTime();
    const linked = [transfer.sourceScanIds, transfer.movedScanIds, details.sourceScanIds, details.movedScanIds]
      .some((ids) => Array.isArray(ids) && ids.map(clean).includes(scanId));
    const fromBin = transfer.fromBin || details.fromBin;
    const toBin = transfer.toBin || details.toBin;
    return time >= scanTime && (linked || clean(fromBin).toUpperCase() === bin || clean(toBin).toUpperCase() === bin);
  });
  return [
    ...laterMovements.map((row) => `${stockMovementType(row)} scan ${scanIdentifier(row)}`),
    ...relatedTransfers.map((transfer) => `bin transfer ${clean(transfer.transferId || transfer._id || transfer.id)}`)
  ];
}

async function saveAuditOrRollback(before, after, req, reason, remarks, action, update) {
  try {
    await ScanAuditLog.create(auditPayload(action, before, after, req, reason, remarks));
  } catch (auditError) {
    const actor = actorFromRequest(req);
    const row = after || before || {};
    try {
      await AuditLog.create({
        eventType: `scan.${String(action || 'UPDATE').toLowerCase()}.audit_fallback`,
        module: 'inventory',
        severity: 'warning',
        message: `Scan ${String(action || 'update').toLowerCase()} recorded using fallback audit storage`,
        actorId: actor.userId || actor.username,
        actorName: actor.name || actor.username,
        actorRole: actor.role,
        deviceId: clean(req?.body?.deviceId || req?.headers?.['x-device-id'] || row.deviceId),
        ipAddress: clean(req?.ip || req?.headers?.['x-forwarded-for']),
        userAgent: clean(req?.headers?.['user-agent']),
        dealerCode: clean(row.dealerCode).toUpperCase(),
        auditId: clean(row.auditId),
        scanId: scanIdentifier(row),
        partNumber: clean(row.partNumber || row.part).toUpperCase(),
        metadata: {
          reason,
          remarks: remarks || '',
          action: String(action || 'UPDATE').toUpperCase(),
          oldData: clone(before),
          newData: clone(after),
          auditStorageError: clean(auditError.message)
        }
      });
      console.warn('Scan audit log used fallback storage:', auditError.message);
      return;
    } catch (fallbackError) {
      auditError.fallbackError = fallbackError;
    }
    try {
      await Inventory.findOneAndUpdate({ _id: before._id || before.id, dealerCode: before.dealerCode }, { $set: before }, { new: true });
    } catch (rollbackError) {
      auditError.rollbackError = rollbackError;
    }
    const error = new Error('Scan change was rolled back because the audit log could not be created.');
    error.status = 500;
    error.cause = auditError;
    error.update = update;
    throw error;
  }
}

async function updateScan(scan, update, req, options = {}) {
  if (!inDatabaseTransaction()) return withDatabaseTransaction(() => updateScan(scan, update, req, options));
  assertScanModificationAccess(req, scan, {
    inwardQuantityAddition: options.inwardQuantityAddition === true
  });
  if (scan && (scan.isDeleted === true || clean(scan.status).toUpperCase() === 'DELETED')) {
    const error = new Error('Deleted scans must be restored before they can be modified.');
    error.status = 409;
    throw error;
  }
  if (Array.isArray(scan?.excelContributions) && scan.excelContributions.length > 1) {
    const changed = update?.$set || update || {};
    if (['qty', 'quantity', 'partNumber', 'normalizedPartNumber', 'bin', 'binLocation'].some(field => Object.prototype.hasOwnProperty.call(changed, field))) {
      const error = new Error('This scan combines multiple Excel uploads. Edit or remove its upload receipts in Upload History first.');
      error.status = 409;
      throw error;
    }
  }
  const { reason, remarks } = requireReason(modificationBody(req, options));
  const before = clone(scan);
  const actor = actorFromRequest(req);
  const modifiedAt = new Date();
  const nextUpdate = updateWithActor(update, actorFields(actor, modifiedAt));
  const dealerCode = clean(req?.activeDealerId || scan?.dealerCode);
  if (!dealerCode || dealerCode.toUpperCase() === 'ALL') {
    const error = new Error('A single dealer context is required to modify a scan.');
    error.status = 400;
    throw error;
  }
  const updateFilter = {
    ...(options.filter || {}),
    _id: scan._id || scan.id,
    dealerCode
  };
  const after = await Inventory.findOneAndUpdate(updateFilter, nextUpdate, { new: true }).lean();
  if (!after) {
    const error = new Error('Scan not found');
    error.status = 404;
    throw error;
  }
  await saveAuditOrRollback(before, after, req, reason, remarks, options.action || 'UPDATE', nextUpdate);
  afterDatabaseCommit(() => {
    invalidateScanCaches([after]);
    emitScanMutation(req, 'scan:modified', { action: options.action || 'UPDATE', scan: after }, [after]);
  });
  return after;
}

async function softDeleteScans(filter, req, options = {}) {
  if (!inDatabaseTransaction()) return withDatabaseTransaction(() => softDeleteScans(filter, req, options));
  assertScanModificationAccess(req);
  const { reason, remarks } = requireReason(modificationBody(req, options));
  const scopedFilter = { ...(filter || {}) };
  if (req?.activeDealerId && req.activeDealerId !== 'ALL') scopedFilter.dealerCode = req.activeDealerId;
  const rows = await Inventory.find({ ...scopedFilter, isDeleted: { $ne: true }, deletedAt: null }).lean();
  rows.forEach(row => assertScanModificationAccess(req, row));
  for (const row of rows) {
    if (Array.isArray(row.excelContributions) && row.excelContributions.length > 1) {
      const error = new Error('This scan combines multiple Excel uploads. Remove the relevant upload in Upload History before deleting the combined scan.');
      error.status = 409;
      throw error;
    }
  }
  for (const row of rows) {
    const dependencies = await findInwardDependencies(row, rows);
    if (dependencies.length) {
      const error = new Error(`Cannot delete inward scan ${scanIdentifier(row)} because dependent stock activity exists: ${dependencies.join(', ')}. Reverse the dependent activity first.`);
      error.status = 409;
      throw error;
    }
  }
  const changed = [];
  const auditIds = [];
  const actor = actorFromRequest(req);
  const deletedAt = new Date();

  try {
    for (const row of rows) {
      const update = {
        isDeleted: true,
        deletedAt,
        deletedBy: actor.userId || actor.username || actor.name,
        deletedByUsername: actor.username,
        deletedByName: actor.name,
        deletedByRole: actor.role,
        deleteReason: reason,
        preDeleteStatus: clean(row.status || row.scanStatus || 'ACCEPTED'),
        preDeleteScanStatus: clean(row.scanStatus || row.status || 'ACCEPTED'),
        preDeleteSyncStatus: clean(row.syncStatus || 'synced'),
        status: 'DELETED',
        scanStatus: 'DELETED',
        syncStatus: 'deleted',
        activeInventory: false,
        remainingQty: 0,
        lastModifiedBy: actor.userId || actor.username || actor.name,
        lastModifiedByUsername: actor.username,
        lastModifiedByName: actor.name,
        lastModifiedByRole: actor.role,
        lastModifiedAt: deletedAt,
        updatedAt: deletedAt
      };
      const after = await Inventory.findOneAndUpdate({ _id: row._id || row.id, dealerCode: row.dealerCode }, { $set: update }, { new: true }).lean();
      if (!after) throw new Error(`Scan ${scanIdentifier(row)} could not be deleted`);
      changed.push({ before: row, after });
      const audit = await ScanAuditLog.create(auditPayload('DELETE', row, after, req, reason, remarks));
      auditIds.push(audit._id || audit.id);
    }
  } catch (error) {
    for (const item of changed) {
      await Inventory.findOneAndUpdate({ _id: item.before._id || item.before.id, dealerCode: item.before.dealerCode }, { $set: item.before }, { new: true }).catch(() => null);
    }
    if (auditIds.length) await ScanAuditLog.deleteMany({ _id: { $in: auditIds } }).catch(() => null);
    if (error.status) throw error;
    const wrapped = new Error('Scan deletion was rolled back because the audit log could not be created.');
    wrapped.status = 500;
    wrapped.cause = error;
    throw wrapped;
  }

  const deletedRows = changed.map((item) => item.after);
  afterDatabaseCommit(() => {
    invalidateScanCaches(deletedRows);
    return Promise.all([refreshPartBinProjections(deletedRows), syncAffectedBinActivity(deletedRows)]);
  });
  afterDatabaseCommit(() => {
    emitScanMutation(req, 'scan:deleted', { action: 'DELETE', count: deletedRows.length, scans: deletedRows }, deletedRows);
  });
  return { deletedCount: deletedRows.length, rows: deletedRows };
}

async function restoreScan(scanId, req) {
  if (!inDatabaseTransaction()) return withDatabaseTransaction(() => restoreScan(scanId, req));
  assertAdmin(req);
  const { reason, remarks } = requireReason(req.body || {});
  const dealerCode = clean(req?.activeDealerId || req?.body?.dealerCode || req?.query?.dealerCode);
  if (!dealerCode || dealerCode.toUpperCase() === 'ALL') {
    const error = new Error('A single dealer context is required to restore a scan.');
    error.status = 400;
    throw error;
  }
  const before = await Inventory.findOne({ ...scanIdFilter(scanId), dealerCode, isDeleted: true }).lean();
  if (!before) {
    const error = new Error('Deleted scan not found');
    error.status = 404;
    throw error;
  }
  const identities = [];
  if (clean(before.qrFingerprint)) identities.push({ qrFingerprint: clean(before.qrFingerprint) });
  if (clean(before.globalUpiKey)) identities.push({ globalUpiKey: clean(before.globalUpiKey) });
  if (identities.length) {
    const active = await Inventory.findOne({
      dealerCode: before.dealerCode,
      auditId: before.auditId,
      $or: identities,
      isDeleted: { $ne: true },
      deletedAt: null
    }).lean();
    if (active) {
      const error = new Error(`Cannot restore this transaction. An active scan with the same barcode already exists. Active Scan ID: ${scanIdentifier(active)}`);
      error.status = 409;
      throw error;
    }
  }
  const restoredAt = new Date();
  const restored = {
    isDeleted: false,
    deletedAt: null,
    status: before.preDeleteStatus || before.preDeleteScanStatus || 'ACCEPTED',
    scanStatus: before.preDeleteScanStatus || before.preDeleteStatus || 'ACCEPTED',
    syncStatus: before.preDeleteSyncStatus || 'synced',
    activeInventory: activeInventoryValue({ ...before, isDeleted: false, status: before.preDeleteStatus, scanStatus: before.preDeleteScanStatus }),
    remainingQty: remainingQtyValue({ ...before, isDeleted: false, status: before.preDeleteStatus, scanStatus: before.preDeleteScanStatus }),
    restoredAt,
    restoredBy: actorFromRequest(req).userId || actorFromRequest(req).username,
    lastModifiedAt: restoredAt,
    lastModifiedBy: actorFromRequest(req).userId || actorFromRequest(req).username,
    lastModifiedByUsername: actorFromRequest(req).username,
    lastModifiedByName: actorFromRequest(req).name,
    lastModifiedByRole: actorFromRequest(req).role,
    updatedAt: restoredAt
  };
  const after = await Inventory.findOneAndUpdate({ _id: before._id || before.id, dealerCode: before.dealerCode }, { $set: restored }, { new: true }).lean();
  try {
    await ScanAuditLog.create(auditPayload('RESTORE', before, after, req, reason, remarks));
  } catch (auditError) {
    await Inventory.findOneAndUpdate({ _id: before._id || before.id, dealerCode: before.dealerCode }, { $set: before }, { new: true }).catch(() => null);
    const error = new Error('Scan restore was rolled back because the audit log could not be created.');
    error.status = 500;
    error.cause = auditError;
    throw error;
  }
  afterDatabaseCommit(() => {
    invalidateScanCaches([after]);
    return Promise.all([refreshPartBinProjections([after]), syncAffectedBinActivity([after])]);
  });
  afterDatabaseCommit(() => {
    emitScanMutation(req, 'scan:modified', { action: 'RESTORE', scan: after }, [after]);
  });
  return after;
}

module.exports = {
  adminError,
  assertAdmin,
  requireReason,
  scanIdFilter,
  updateScan,
  softDeleteScans,
  restoreScan
};
