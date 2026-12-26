const express = require('express');
const Inventory = require('../models/Inventory');
const MasterPart = require('../models/MasterPart');
const Bin = require('../models/Bin');
const Dealer = require('../models/Dealer');
const Device = require('../models/Device');
const User = require('../models/User');
const VerificationLog = require('../models/VerificationLog');
const DuplicateScanLog = require('../models/DuplicateScanLog');
const auth = require('./auth');
const inventory = require('./inventory');
const scanModification = require('../services/ScanModificationService');
const { withDatabaseTransaction } = require('../services/prisma');
const passwordReset = require('../services/PasswordResetService');
const { cleanText, normalizePartNumber } = require('../utils/normalize');

const router = express.Router();
const DELETE_MESSAGE = 'Are you sure you want to delete this data? This action cannot be undone.';

router.post('/users/:userId/send-password-reset', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    await auth.protectSuperAdminMutation(req.user, req.params.userId, {});
    const result = await passwordReset.requestReset(user.username, req, { admin: true });
    return res.status(result.limited ? 429 : 200).json({ success: Boolean(result.sent), message: result.message });
  } catch (error) {
    console.error('Admin password reset request failed:', error.message);
    return res.status(error.status || 503).json({ success: false, message: error.status ? error.message : passwordReset.MAIL_ERROR });
  }
});

function publicMobileDevice(device = {}) {
  return {
    id: device._id,
    deviceId: device.deviceId || '',
    deviceName: device.deviceName || '',
    userId: device.userId || '',
    userName: device.userName || device.staffName || device.loginId || '',
    dealerCode: device.dealerCode || '',
    dealerName: device.dealerName || '',
    lastActiveTime: device.lastSeen || device.lastActivity || '',
    lastSeen: device.lastSeen || '',
    appVersion: device.appVersion || '',
    batteryStatus: device.batteryPercent === undefined || device.batteryPercent === null ? '' : `${device.batteryPercent}%`,
    batteryPercent: device.batteryPercent,
    onlineStatus: device.status || 'offline',
    status: device.status || 'offline',
    pendingSyncCount: Number(device.pendingCount || 0),
    pendingCount: Number(device.pendingCount || 0),
    failedCount: Number(device.failedCount || 0),
    approved: device.approved !== false,
    blocked: device.approved === false || device.scannerStatus === 'blocked' || device.syncStatus === 'blocked',
    scannerStatus: device.scannerStatus || '',
    syncStatus: device.syncStatus || ''
  };
}

function normalizedPartNumber(value) {
  return normalizePartNumber(value);
}

function dealerCode(value) {
  return inventory.normalizeDealerCode(value);
}

function partMatch(partNumber, dealer = '') {
  const normalized = normalizedPartNumber(partNumber);
  const regex = new RegExp(String(normalized || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const clauses = [
    { normalizedPartNumber: normalized },
    { partNo: normalized },
    { partNumber: normalized },
    { part: normalized },
    { rawScan: regex },
    { rawScanString: regex },
    { rawUpi: regex }
  ];
  const filter = { $or: clauses };
  if (dealer) filter.dealerCode = dealerCode(dealer);
  return filter;
}

function transactionPartMatch(partNumber, dealer = '') {
  return inventory.applyTransactionScanFilter(partMatch(partNumber, dealer));
}

function scanIdMatch(scanId) {
  const id = String(scanId || '').trim();
  return { $or: [{ scanId: id }, { uniqueScanId: id }, { _id: id }] };
}

function dateRangeFilter(body = {}) {
  const filter = {};
  const from = body.fromDate || body.dateFrom || body.from;
  const to = body.toDate || body.dateTo || body.to;
  if (from || to) {
    filter.timestamp = {};
    const fromDate = from ? new Date(from) : null;
    const toDate = to ? new Date(to) : null;
    if (fromDate && !Number.isNaN(fromDate.getTime())) filter.timestamp.$gte = fromDate;
    if (toDate && !Number.isNaN(toDate.getTime())) {
      toDate.setHours(23, 59, 59, 999);
      filter.timestamp.$lte = toDate;
    }
  }
  return filter;
}

function scanCriteria(body = {}) {
  const filter = { ...dateRangeFilter(body) };
  if (body.dealerCode) filter.dealerCode = dealerCode(body.dealerCode);
  if (body.partNumber) Object.assign(filter, partMatch(body.partNumber, body.dealerCode));
  return filter;
}

async function unknownScanFilter(extra = {}) {
  const scans = await Inventory.find(extra).select('_id normalizedPartNumber partNumber part dealerCode warnings isMasterMatched').lean();
  const parts = Array.from(new Set(scans.map((scan) => normalizedPartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part)).filter(Boolean)));
  const masters = parts.length ? await MasterPart.find({ normalizedPartNumber: { $in: parts } }).select('normalizedPartNumber partNumber partNo dealerCode').lean() : [];
  const masterByDealer = new Set();
  const masterByPart = new Set();
  masters.forEach((master) => {
    const partNo = normalizedPartNumber(master.normalizedPartNumber || master.partNumber || master.partNo);
    const code = dealerCode(master.dealerCode);
    if (partNo) masterByPart.add(partNo);
    if (partNo && code) masterByDealer.add(`${partNo}::${code}`);
  });
  const ids = scans
    .filter((scan) => {
      const partNo = normalizedPartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part);
      const code = dealerCode(scan.dealerCode);
      return !partNo || !(masterByDealer.has(`${partNo}::${code}`) || masterByPart.has(partNo));
    })
    .map((scan) => scan._id);
  return { _id: { $in: ids } };
}

async function emitRefresh(req) {
  if (!req.io) return;
  req.io.emit('scan:deleted');
  req.io.emit('master:update');
  req.io.emit('dealers:update');
  req.io.emit('stats:update');
}

async function cleanupDeleteByScope(scope, code = '', req = {}) {
  const dealerFilter = code ? { dealerCode: code } : {};
  if (scope === 'old-bin-data') {
    const [binsDeleted, masterUpdated, scanUpdated] = await Promise.all([
      Bin.deleteMany(dealerFilter),
      MasterPart.updateMany(dealerFilter, { $set: { bin: '', binLocation: '' } }),
      Inventory.updateMany(dealerFilter, { $set: { bin: '', binLocation: '' } })
    ]);
    return {
      binsDeleted: binsDeleted.deletedCount || 0,
      masterUpdated: masterUpdated.modifiedCount || 0,
      scansUpdated: scanUpdated.modifiedCount || 0
    };
  }

  if (scope === 'unknown-part-scan-data') {
    const [legacyUnknownDeleted, verificationDeleted] = await Promise.all([
      scanModification.softDeleteScans(
        { ...dealerFilter, $or: [{ masterFound: false }, { masterMatch: false }, { isMasterMatched: false }] },
        req,
        { reason: req.body?.reason, remarks: req.body?.remarks }
      ),
      VerificationLog.deleteMany({ ...dealerFilter, found: false })
    ]);
    return {
      scansDeleted: legacyUnknownDeleted.deletedCount || 0,
      verificationDeleted: verificationDeleted.deletedCount || 0
    };
  }

  if (scope === 'mobile-scan-data') {
    const [scanResult, verificationResult, duplicateLogsDeleted] = await Promise.all([
      scanModification.softDeleteScans(
        { ...dealerFilter, source: { $in: ['mobile', 'camera'] } },
        req,
        { reason: req.body?.reason, remarks: req.body?.remarks }
      ),
      VerificationLog.deleteMany({ ...dealerFilter, source: { $in: ['mobile', 'camera'] } }),
      DuplicateScanLog.deleteMany({ ...dealerFilter, source: { $in: ['mobile', 'camera', ''] } })
    ]);
    return {
      scansDeleted: scanResult.deletedCount || 0,
      verificationDeleted: verificationResult.deletedCount || 0,
      duplicateLogsDeleted: duplicateLogsDeleted.deletedCount || 0
    };
  }

  if (scope === 'manual-entry-data') {
    const [scanResult, verificationResult, duplicateLogsDeleted] = await Promise.all([
      scanModification.softDeleteScans(
        { ...dealerFilter, source: 'manual' },
        req,
        { reason: req.body?.reason, remarks: req.body?.remarks }
      ),
      VerificationLog.deleteMany({ ...dealerFilter, source: 'manual' }),
      DuplicateScanLog.deleteMany({ ...dealerFilter, source: 'manual' })
    ]);
    return {
      scansDeleted: scanResult.deletedCount || 0,
      verificationDeleted: verificationResult.deletedCount || 0,
      duplicateLogsDeleted: duplicateLogsDeleted.deletedCount || 0
    };
  }

  if (scope === 'selected-dealer-data') {
    return deleteDealerData(
      { ...req, params: { ...(req.params || {}), dealerCode: code } },
      {
        status() { return this; },
        json(payload) { this.payload = payload; return payload; }
      },
      'all'
    );
  }

  throw new Error('Invalid cleanup scope');
}

async function deleteDealerData(req, res, scope) {
  try {
    const code = dealerCode(req.params.dealerCode);
    if (!code) return res.status(400).json({ success: false, message: 'Dealer code is required' });

    const result = { dealerCode: code, scansDeleted: 0, duplicateLogsDeleted: 0, masterPartsDeleted: 0, binsDeleted: 0, dealerDeactivated: false };
    if (scope === 'scans' || scope === 'all') {
      result.scansDeleted = (await scanModification.softDeleteScans(
        { dealerCode: code },
        req,
        { reason: req.body?.reason, remarks: req.body?.remarks }
      )).deletedCount || 0;
      result.duplicateLogsDeleted = (await DuplicateScanLog.deleteMany({ dealerCode: code })).deletedCount || 0;
    }
    if (scope === 'master-parts' || scope === 'all') result.masterPartsDeleted = (await MasterPart.deleteMany({ dealerCode: code })).deletedCount || 0;
    if (scope === 'bins' || scope === 'all') result.binsDeleted = (await Bin.deleteMany({ dealerCode: code })).deletedCount || 0;
    if (scope === 'all') result.dealerDeactivated = Boolean(await Dealer.findOneAndUpdate({ dealerCode: code }, { active: false }, { new: true }));
    if (scope !== 'scans') await emitRefresh(req);
    return res.json({ success: true, ...result });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
}

router.get('/mobile-devices', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const devices = await Device.find({ deviceType: 'mobile', removedAt: null }).sort({ lastSeen: -1, updatedAt: -1 }).limit(500).lean();
    return res.json({ success: true, count: devices.length, devices: devices.map(publicMobileDevice) });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/mobile-device/block', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const deviceId = cleanText(req.body.deviceId || req.body.id || '');
    const block = req.body.block !== false && req.body.approved !== true;
    if (!deviceId) return res.status(400).json({ success: false, message: 'Device ID is required' });
    const device = await Device.findOneAndUpdate(
      { deviceId },
      {
        approved: !block,
        scannerStatus: block ? 'blocked' : 'ready',
        syncStatus: block ? 'blocked' : 'idle',
        lastError: block ? 'Blocked by admin' : '',
        disconnectedBy: req.user.username || req.user.name || 'admin',
        disconnectedAt: block ? new Date() : undefined
      },
      { new: true }
    ).lean();
    if (!device) return res.status(404).json({ success: false, message: 'Mobile device not found' });
    req.io?.emit('devices:update');
    req.io?.emit(block ? 'mobile:blocked' : 'mobile:approved', { deviceId, blocked: block });
    return res.json({ success: true, blocked: block, device: publicMobileDevice(device) });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/mobile-device/force-logout', auth.requireAuth, auth.requireSuperAdmin, async (req, res) => {
  try {
    const deviceId = cleanText(req.body.deviceId || req.body.id || '');
    const reason = cleanText(req.body.reason || '');
    if (!deviceId) return res.status(400).json({ success: false, message: 'Device ID is required' });
    if (!reason) return res.status(400).json({ success: false, message: 'A reason is required for force logout.' });
    const sessionUser = await User.findOne({ activeSessionDeviceId: deviceId }).lean();
    if (sessionUser?.activeSessionId) {
      await require('../services/AuthSessionService').end(sessionUser._id, sessionUser.activeSessionId, req, 'auth.force_logout', reason);
    }
    const device = await Device.findOneAndUpdate(
      { deviceId },
      {
        status: 'offline',
        scannerStatus: 'disconnected',
        disconnectedAt: new Date(),
        disconnectedBy: req.user.username || req.user.name || 'admin'
      },
      { new: true }
    ).lean();
    req.io?.emit('mobile:force-logout', { deviceId, message: 'Force logout requested by admin' });
    req.io?.emit('devices:update');
    return res.json({ success: true, message: 'Force logout sent', device: device ? publicMobileDevice(device) : { deviceId } });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/mobile-device/message', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const deviceId = cleanText(req.body.deviceId || '');
    const message = cleanText(req.body.message || '');
    if (!message) return res.status(400).json({ success: false, message: 'Message is required' });
    req.io?.emit('mobile:message', { deviceId, message, sentAt: new Date(), sentBy: req.user.username || req.user.name || 'admin' });
    return res.json({ success: true, message: 'Message sent' });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.delete('/dealer/:dealerCode/scans', auth.requireAuth, auth.requireAdmin, (req, res) => deleteDealerData(req, res, 'scans'));
router.delete('/dealer/:dealerCode/master', auth.requireAuth, auth.requireAdmin, (req, res) => deleteDealerData(req, res, 'master-parts'));
router.delete('/dealer/:dealerCode/master-parts', auth.requireAuth, auth.requireAdmin, (req, res) => deleteDealerData(req, res, 'master-parts'));
router.delete('/dealer/:dealerCode/bins', auth.requireAuth, auth.requireAdmin, (req, res) => deleteDealerData(req, res, 'bins'));
router.delete('/dealer/:dealerCode/all', auth.requireAuth, auth.requireAdmin, (req, res) => deleteDealerData(req, res, 'all'));

router.get('/part/check', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const partNo = normalizedPartNumber(req.query.partNumber);
    const code = dealerCode(req.query.dealerCode);
    if (!partNo) return res.status(400).json({ success: false, message: 'Part number is required' });
    const scanFilter = transactionPartMatch(partNo, code);
    const [masterRecord, scanCount, bins, lastScan] = await Promise.all([
      MasterPart.findOne(partMatch(partNo, code)).lean(),
      Inventory.countDocuments(scanFilter),
      Inventory.distinct('binLocation', scanFilter),
      Inventory.findOne(scanFilter).sort({ timestamp: -1, createdAt: -1 }).lean()
    ]);
    res.json({
      success: true,
      normalizedPartNumber: partNo,
      masterRecord,
      scanCount,
      binLocations: bins.filter(Boolean),
      lastScanTime: lastScan ? lastScan.timestamp : null,
      reportsAffected: scanCount ? ['All scan-based reports for this part'] : []
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

async function partPreview(partNo, code = '') {
  const scanFilter = transactionPartMatch(partNo, code);
  const [masterRecord, scanCount, lastScan] = await Promise.all([
    MasterPart.findOne(partMatch(partNo, code)).lean(),
    Inventory.countDocuments(scanFilter),
    Inventory.findOne(scanFilter).sort({ timestamp: -1, createdAt: -1 }).lean()
  ]);
  return {
    partNumber: normalizedPartNumber(partNo),
    dealer: code || (lastScan && (lastScan.dealerName || lastScan.dealerCode)) || (masterRecord && (masterRecord.dealerName || masterRecord.dealerCode)) || '',
    scanCount,
    lastScanTime: lastScan ? lastScan.timestamp : null,
    masterFound: Boolean(masterRecord)
  };
}

function listedParts(body = {}) {
  const raw = Array.isArray(body.parts) ? body.parts.join('\n') : String(body.parts || body.partNumbers || '');
  return Array.from(new Set(raw.split(/[\n,;]+/).map(normalizedPartNumber).filter(Boolean)));
}

router.post('/parts/check', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const code = dealerCode(req.body.dealerCode || req.query.dealerCode);
    const parts = listedParts(req.body);
    const rows = await Promise.all(parts.map((partNo) => partPreview(partNo, code)));
    res.json({ success: true, rows, count: rows.length });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.delete('/parts/scans', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const code = dealerCode(req.body.dealerCode || req.query.dealerCode);
    const parts = listedParts(req.body);
    const filters = parts.map((partNo) => partMatch(partNo, code));
    const result = filters.length
      ? await scanModification.softDeleteScans({ $or: filters }, req, { reason: req.body?.reason, remarks: req.body?.remarks })
      : { deletedCount: 0 };
    await emitRefresh(req);
    res.json({ success: true, deletedCount: result.deletedCount || 0, count: parts.length });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.delete('/parts/all', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const code = dealerCode(req.body.dealerCode || req.query.dealerCode);
    const parts = listedParts(req.body);
    const filters = parts.map((partNo) => partMatch(partNo, code));
    const [masterResult, scanResult] = filters.length ? await Promise.all([
      MasterPart.deleteMany({ $or: filters }),
      scanModification.softDeleteScans({ $or: filters }, req, { reason: req.body?.reason, remarks: req.body?.remarks })
    ]) : [{ deletedCount: 0 }, { deletedCount: 0 }];
    await emitRefresh(req);
    res.json({ success: true, masterDeleted: masterResult.deletedCount || 0, scansDeleted: scanResult.deletedCount || 0, count: parts.length });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.delete('/part/master', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const partNo = normalizedPartNumber(req.body.partNumber || req.query.partNumber);
    const code = dealerCode(req.body.dealerCode || req.query.dealerCode);
    const result = await MasterPart.deleteMany(partMatch(partNo, code));
    await emitRefresh(req);
    res.json({ success: true, deletedCount: result.deletedCount || 0 });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.delete('/scans/:scanId', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const result = await scanModification.softDeleteScans(scanIdMatch(req.params.scanId), req, { reason: req.body?.reason, remarks: req.body?.remarks });
    res.json({ success: true, message: DELETE_MESSAGE, deletedCount: result.deletedCount || 0 });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.post('/scans/delete-selected', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const ids = [...new Set((Array.isArray(req.body.ids) ? req.body.ids : [])
      .filter(id => typeof id === 'string').map(id => id.trim()).filter(Boolean))];
    if (!ids.length) return res.status(400).json({ success: false, message: 'Select scans to delete' });
    const code = dealerCode(req.body.dealerCode || req.activeDealerId);
    if (!code || code === 'ALL' || (req.activeDealerId && req.activeDealerId !== 'ALL' && code !== dealerCode(req.activeDealerId))) {
      return res.status(400).json({ success: false, message: 'Select one authorized dealer before deleting scans.' });
    }
    const databaseIds = req.body.idType === 'database';
    if (ids.length > (databaseIds ? 15000 : 5000)) {
      return res.status(413).json({ success: false, message: 'Selection is too large. Narrow the history and retry.' });
    }
    // Database IDs from history need only the primary key lookup. Legacy
    // callers can still supply the scan ID aliases using three IN predicates.
    const idFilter = databaseIds ? { _id: { $in: ids } }
      : { $or: ['scanId', 'uniqueScanId', '_id'].map(field => ({ [field]: { $in: ids } })) };
    const result = await scanModification.softDeleteScans({ dealerCode: code, ...idFilter }, req, {
      reason: req.body?.reason, remarks: req.body?.remarks
    });
    // softDeleteScans already publishes one small committed-change notice.
    // Re-emitting master/dealer events here causes every open tab to reload.
    const deleted = result.rows.map(row => ({
      _id: String(row._id || row.id), scanId: row.scanId, uniqueScanId: row.uniqueScanId, syncKey: row.syncKey, localId: row.localId
    }));
    res.json({ success: true, deletedCount: result.deletedCount || 0, deleted, requestedCount: ids.length });
  } catch (error) {
    const detail = String(error.meta?.code || '') + ' ' + String(error.message || '');
    if (error.code === 'P2028' || /55P03|57014|lock timeout|statement timeout/i.test(detail)) {
      return res.status(409).json({ success: false, message: 'Database is busy or the delete exceeded its safe time limit. No uncommitted scans were deleted. Refresh history before retrying.' });
    }
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.post('/scans/delete-by-parts', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const parts = listedParts(req.body);
    const code = dealerCode(req.body.dealerCode || req.query.dealerCode);
    const base = dateRangeFilter(req.body);
    const filters = parts.map((partNo) => ({ ...base, ...partMatch(partNo, code) }));
    const result = filters.length
      ? await scanModification.softDeleteScans({ $or: filters }, req, { reason: req.body?.reason, remarks: req.body?.remarks })
      : { deletedCount: 0 };
    res.json({ success: true, message: DELETE_MESSAGE, deletedCount: result.deletedCount || 0, count: parts.length });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.post('/cleanup-unknown-parts', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const filter = await unknownScanFilter(scanCriteria(req.body));
    const result = await scanModification.softDeleteScans(filter, req, { reason: req.body?.reason, remarks: req.body?.remarks });
    res.json({ success: true, message: DELETE_MESSAGE, deletedCount: result.deletedCount || 0 });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.post('/cleanup-delete', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const scope = String(req.body.scope || '').trim();
    const code = dealerCode(req.body.dealerCode || req.query.dealerCode);
    if (scope === 'selected-dealer-data' && !code) {
      return res.status(400).json({ success: false, message: 'Dealer code is required' });
    }
    const result = await cleanupDeleteByScope(scope, code, req);
    await emitRefresh(req);
    return res.json({ success: true, scope, dealerCode: code, ...result });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
});

router.delete('/part/scans', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const partNo = normalizedPartNumber(req.body.partNumber || req.query.partNumber);
    const code = dealerCode(req.body.dealerCode || req.query.dealerCode);
    const result = await scanModification.softDeleteScans(partMatch(partNo, code), req, { reason: req.body?.reason, remarks: req.body?.remarks });
    await emitRefresh(req);
    res.json({ success: true, deletedCount: result.deletedCount || 0 });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.delete('/part/all', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const partNo = normalizedPartNumber(req.body.partNumber || req.query.partNumber);
    const code = dealerCode(req.body.dealerCode || req.query.dealerCode);
    const { masterResult, scanResult } = await withDatabaseTransaction(async () => {
      const scanResult = await scanModification.softDeleteScans(partMatch(partNo, code), req, { reason: req.body?.reason, remarks: req.body?.remarks });
      const masterResult = await MasterPart.deleteMany(partMatch(partNo, code));
      return { masterResult, scanResult };
    });
    await emitRefresh(req);
    res.json({ success: true, masterDeleted: masterResult.deletedCount || 0, scansDeleted: scanResult.deletedCount || 0 });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

module.exports = router;
