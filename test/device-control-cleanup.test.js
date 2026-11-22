const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Device = require('../models/Device');
const AuditLog = require('../models/AuditLog');
const ScannerLog = require('../models/ScannerLog');
const router = require('../routes/devices');
const scannerRouter = require('../routes/scannerNetwork');

function handler(path, from = router) {
  const route = from.stack.find(layer => layer.route?.path === path)?.route;
  assert.ok(route);
  return route.stack.at(-1).handle;
}

function response() {
  return { statusCode: 200, payload: null, status(code) { this.statusCode = code; return this; },
    json(value) { this.payload = value; return this; } };
}

test('device control shows copy and open actions for the mobile scanner URL', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/Daksh.html'), 'utf8');
  const mobileUrlControl = html.match(/<div class="device-address-field mobile-scanner-address">[\s\S]*?<\/div><\/div>/)?.[0];
  assert.ok(mobileUrlControl);
  assert.doesNotMatch(mobileUrlControl, /sr-only/);
  assert.match(mobileUrlControl, /id="mobileWebScannerUrl"/);
  assert.match(mobileUrlControl, /id="copyMobileScannerUrlBtn"[^>]*>Copy URL<\/button>/);
  assert.match(mobileUrlControl, /id="openMobileWebScannerBtn"[^>]*>Open on mobile<\/a>/);
});

test('clear offline devices is dealer scoped and never selects online registrations', async () => {
  const savedUpdate = Device.updateMany;
  const savedAudit = AuditLog.create;
  const filters = [];
  try {
    Device.updateMany = async filter => { filters.push(filter); return { modifiedCount: filters.length === 1 ? 0 : 2 }; };
    AuditLog.create = async () => ({});
    const res = response();
    await handler('/clear-offline')({ body: { dealerCode: '24644' }, activeDealerId: '24644',
      user: { id: 'admin-1', username: 'admin', sessionId: 'session-1' }, io: { emit() {} } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.clearedCount, 2);
    assert.deepEqual(filters[1], { dealerCode: '24644', status: 'offline', removedAt: null });
  } finally {
    Device.updateMany = savedUpdate;
    AuditLog.create = savedAudit;
  }
});

test('clearing connection logs selects only offline devices for the chosen dealer', async () => {
  const savedFind = Device.find;
  const savedDelete = ScannerLog.deleteMany;
  try {
    Device.find = filter => {
      assert.deepEqual(filter, { dealerCode: '24644', status: 'offline' });
      return { async lean() { return [{ deviceId: 'old-phone' }]; } };
    };
    ScannerLog.deleteMany = async filter => {
      assert.deepEqual(filter, { deviceId: { $in: ['old-phone'] } });
      return { deletedCount: 3 };
    };
    const res = response();
    await handler('/logs/clear', scannerRouter)({ body: {}, activeDealerId: '24644', io: { emit() {} } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.deletedCount, 3);
  } finally {
    Device.find = savedFind;
    ScannerLog.deleteMany = savedDelete;
  }
});

test('individual clear cannot remove an online or other-dealer device', async () => {
  const savedFind = Device.findOneAndUpdate;
  try {
    Device.findOneAndUpdate = filter => {
      assert.deepEqual(filter, { deviceId: 'phone-1', dealerCode: '24644', status: 'offline', removedAt: null });
      return { async lean() { return null; } };
    };
    const res = response();
    await handler('/remove-offline')({ body: { deviceId: 'phone-1' }, activeDealerId: '24644',
      user: { id: 'admin-1', username: 'admin' } }, res);
    assert.equal(res.statusCode, 409);
  } finally { Device.findOneAndUpdate = savedFind; }
});
