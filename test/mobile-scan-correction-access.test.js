const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { assertScanModificationAccess } = require('../utils/scanModificationAccess');
const { getAvailableQrStock } = require('../services/QrAvailableStockService');

test('mobile scan correction is limited to the authorized dealer, audit, and originating device', () => {
  const scan = {
    _id: 'server-scan-1',
    dealerCode: 'D1',
    auditId: 'A1',
    deviceId: 'device-1'
  };
  const req = {
    user: { role: 'mobile_user', dealerAccess: ['D1'] },
    activeDealerId: 'D1',
    authorizedAuditId: 'A1',
    body: { deviceId: 'device-1' }
  };

  assert.doesNotThrow(() => assertScanModificationAccess(req, scan, {
    mobileCorrection: true,
    deviceId: req.body.deviceId
  }));
  assert.throws(() => assertScanModificationAccess({
    ...req,
    body: { deviceId: 'other-device' }
  }, scan, { mobileCorrection: true, deviceId: 'other-device' }), /cannot correct/);
  assert.throws(() => assertScanModificationAccess({
    ...req,
    activeDealerId: 'D2'
  }, scan, { mobileCorrection: true, deviceId: 'device-1' }), /another dealer/);
  assert.throws(() => assertScanModificationAccess({
    ...req,
    authorizedAuditId: 'A2'
  }, scan, { mobileCorrection: true, deviceId: 'device-1' }), /another audit/);
});

test('mobile correction route targets the existing scan through the audited modification service', () => {
  const source = fs.readFileSync('routes/mobile.js', 'utf8');
  const start = source.indexOf("router.patch('/scan/:scanId/correction'");
  const end = source.indexOf("router.get('/status'", start);
  assert.ok(start >= 0 && end > start, 'mobile correction endpoint should be registered');
  const route = source.slice(start, end);
  assert.match(route, /Inventory\.findOne\(/);
  assert.match(route, /scanModification\.updateScan\(scan/);
  assert.match(route, /lastCorrectionId: \{ \$ne: correctionId \}/);
  assert.match(route, /alreadyApplied: true/);
  assert.match(route, /code: 'SCAN_CHANGED'/);
  assert.match(route, /mobileCorrection: mobileUser/);
  assert.match(route, /BIN_CORRECTION_BREAKS_LEDGER/);
  assert.match(route, /getAvailableQrStock\(dealerCode, \{ partNumber: correctedPart \}\)/);
  assert.match(route, /loadAffectedPartLedger/);
  assert.match(route, /refreshMobileCorrectionProjections\(updated, dealerCode\)/);
  assert.doesNotMatch(route, /await refreshMobileCorrectionProjections/);
  assert.doesNotMatch(source.slice(0, start), /recoverStockBins\(dealerCode\)/);
  assert.doesNotMatch(route, /Inventory\.create\(|Inventory\.insertMany\(/);
});

test('mobile sync acknowledgment returns the stable row ID and concurrency version', () => {
  const source = fs.readFileSync('routes/sync.js', 'utf8');
  const start = source.indexOf('function scanPublicDebug(');
  const end = source.indexOf('\nfunction incomingScansFromBody', start);
  assert.ok(start >= 0 && end > start);
  const response = source.slice(start, end);
  assert.match(response, /id: scan\._id/);
  assert.match(response, /updatedAt: scan\.updatedAt/);
});

test('correction stock validation loads only the affected part records', async () => {
  let scanFilter;
  let localFilter;
  await getAvailableQrStock('D1', {
    partNumber: '83505AAH000SS',
    resolveCurrentAudit: async () => ({ dealerCode: 'D1', auditId: 'A1', auditStatus: 'ACTIVE' }),
    loadRows: async filter => { scanFilter = filter; return []; },
    loadLocalParts: async filter => { localFilter = filter; return []; }
  });
  assert.equal(scanFilter.dealerCode, 'D1');
  assert.equal(scanFilter.auditId, 'A1');
  assert.ok(scanFilter.$or.some(row => row.normalizedPartNumber === '83505AAH000SS'));
  assert.ok(localFilter.OR.some(row => row.normalizedPartNumber === '83505AAH000SS'));
});
