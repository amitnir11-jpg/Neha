const test = require('node:test');
const assert = require('node:assert/strict');
const inventory = require('../routes/inventory');
const Bin = require('../models/Bin');
const binService = require('../services/DealerBinService');
const access = require('../services/AccessControlService');

function response() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.headers[name] = value; return this; },
    json(value) { this.body = value; return this; }
  };
}

async function withMocks({ existing = null, permission = true, serviceResult = {}, role = 'audit_user' } = {}, run) {
  const originals = {
    findOne: Bin.findOne,
    ensure: binService.ensureActiveDealerBin,
    loadPolicy: access.loadPolicy,
    effectivePermissions: access.effectivePermissions
  };
  const calls = { service: [], policy: 0 };
  Bin.findOne = filter => {
    assert.deepEqual(filter, { dealerCode: '1234', binCode: '5656' });
    return { lean: async () => existing };
  };
  binService.ensureActiveDealerBin = async (...args) => { calls.service.push(args); return serviceResult; };
  access.loadPolicy = async () => { calls.policy++; return {}; };
  access.effectivePermissions = () => ({ create: permission });
  try {
    const res = response();
    await inventory.resolveScanBin({ body: { dealerCode: '1234', binLocation: '5656', scanType: 'INWARD' }, user: { role } }, res);
    return { res, calls };
  } finally {
    Bin.findOne = originals.findOne;
    binService.ensureActiveDealerBin = originals.ensure;
    access.loadPolicy = originals.loadPolicy;
    access.effectivePermissions = originals.effectivePermissions;
  }
}

test('resolve-bin returns an active bin after one lookup without permission or mutation work', async () => {
  const { res, calls } = await withMocks({ existing: { active: true, isArchived: false } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.valid, true);
  assert.equal(res.body.created, false);
  assert.equal(res.headers['Cache-Control'], 'private, no-store');
  assert.equal(calls.policy, 0);
  assert.equal(calls.service.length, 0);
});

test('resolve-bin creates a missing inward bin only with the existing create permission', async () => {
  const { res, calls } = await withMocks({ serviceResult: { created: true, reactivated: false } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.created, true);
  assert.deepEqual(calls.service[0], ['1234', '5656', { createForInward: true, reactivateForInward: true }]);
  assert.equal(calls.policy, 1);
});

test('resolve-bin rejects an unauthorized create without touching bin master', async () => {
  const { res, calls } = await withMocks({ permission: false });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'BIN_CREATE_NOT_PERMITTED');
  assert.equal(calls.service.length, 0);
});

test('resolve-bin reactivates an inactive bin through the same authorized transaction service', async () => {
  const { res, calls } = await withMocks({
    existing: { active: false, isArchived: true },
    serviceResult: { created: false, reactivated: true }
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.reactivated, true);
  assert.equal(calls.service.length, 1);
});
