const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const { savedAuditPrice } = require('../utils/partMasterPrice');

function loadFunction(file, start, end, context) {
  const source = fs.readFileSync(file, 'utf8');
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))), context);
  return context;
}

function priceHarness(savedScan = null, savedStock = null) {
  let lookups = 0;
  const reads = [];
  const model = (name, row) => ({ findOne: () => {
    reads.push(name);
    return { sort: () => ({ lean: async () => row }) };
  } });
  const context = loadFunction('routes/sync.js', 'async function getMasterPrice(', 'function validDate(', {
    getPriceFromPartMaster: async () => { lookups++; return { partNumber: 'PART1', mrp: 100, dlc: 80 }; },
    Inventory: model('inventory', savedScan), DealerStock: model('stock', savedStock),
    normalizePartNo: value => value, upper: value => value, clean: value => value, savedAuditPrice
  });
  return { context, reads, lookups: () => lookups };
}

test('save reuses validated price and preserves the audit price snapshot', async () => {
  const { context, reads, lookups } = priceHarness({ partNumber: 'PART1', mrp: 65, dlc: 53.65 });
  const result = await context.getMasterPrice('PART1', '11688', {}, 'AUD1', { partNumber: 'PART1', mrp: 100, dlc: 80 });
  assert.equal(lookups(), 0);
  assert.deepEqual(reads, ['inventory', 'stock']);
  assert.equal(result.mrp, 65);
  assert.equal(result.dlc, 53.65);
});

test('pricing callers without a validation result still resolve current master pricing', async () => {
  const { context, lookups } = priceHarness();
  const result = await context.getMasterPrice('PART1', '11688', null, 'AUD1');
  assert.equal(lookups(), 1);
  assert.equal(result.mrp, 100);
  assert.equal(result.dlc, 80);
});

test('dealer access reuses request mappings while rejecting unauthorized dealers', async () => {
  let reads = 0;
  const context = loadFunction('routes/auth.js', 'async function validateUserDealerAccess(', 'function applyRequestDealer(', {
    normalizeAccessCode: value => value, normalizeRole: value => value,
    userDealerAccessCodes: async () => { reads++; return ['11688']; }
  });
  assert.equal((await context.validateUserDealerAccess({ role: 'audit_user' }, '11688', ['11688'])).allowed, true);
  assert.equal((await context.validateUserDealerAccess({ role: 'audit_user' }, 'OTHER', ['11688'])).allowed, false);
  assert.equal(reads, 0);
  assert.equal((await context.validateUserDealerAccess({ role: 'audit_user' }, '11688')).allowed, true);
  assert.equal(reads, 1);
});

test('authenticated manual saves do not query device identity', async () => {
  let deviceReads = 0;
  const context = loadFunction('routes/sync.js', 'async function resolveScanUserContext(', 'function normalizeScanType(', {
    clean: value => String(value || '').trim(),
    applyUserContext: (target, user) => Object.assign(target, user),
    auth: { normalizeRole: value => value },
    normalizeSource: value => value,
    Device: { findOne: () => { deviceReads++; return { lean: async () => null }; } },
    userByContext: () => assert.fail('Authenticated identity must remain complete')
  });
  const result = await context.resolveScanUserContext({ user: { id: 'USER1', name: 'Auditor', username: 'auditor', role: 'audit_user' } }, { source: 'manual', deviceId: 'WEB1' });
  assert.equal(deviceReads, 0);
  assert.equal(result.userId, 'USER1');
  assert.equal(result.role, 'audit_user');
  await context.resolveScanUserContext({ user: { id: 'USER1', name: 'Auditor', username: 'auditor', role: 'audit_user' } }, { source: 'barcode', deviceId: 'WEB1' });
  assert.equal(deviceReads, 0, 'keyboard barcode scanners use the authenticated browser identity');
  await context.resolveScanUserContext({ user: { id: 'USER1', name: 'Auditor', username: 'auditor', role: 'audit_user' } }, { source: 'mobile', deviceId: 'PHONE1' });
  assert.equal(deviceReads, 1, 'mobile device enrichment must remain');
});

test('manual part/bin duplicate lookup stops after the first eligible indexed candidate', async () => {
  let findCalls = 0;
  let findOneCalls = 0;
  const expected = { _id: 'scan-1', partNumber: 'PART1', binLocation: 'A1' };
  const context = loadFunction('routes/sync.js', 'async function findManualPartBinDuplicate(', 'async function scanPolicyResult(', {
    isManualEntry: () => true,
    upper: value => String(value || '').trim().toUpperCase(),
    clean: value => String(value || '').trim(),
    normalizePartNumber: value => String(value || '').trim().toUpperCase(),
    upiCodeValue: () => '',
    require: () => ({ activeStockTransaction: () => true }),
    Inventory: {
      findOne(query) {
        findOneCalls++;
        assert.equal(query.dealerCode, '11646');
        assert.equal(query.auditId, 'AUD1');
        assert.equal(query.scanType, 'INWARD');
        return { sort: spec => {
          assert.equal(JSON.stringify(spec), JSON.stringify({ timestamp: 1, createdAt: 1 }));
          return { lean: async () => expected };
        } };
      },
      find() { findCalls++; return assert.fail('eligible candidate should avoid loading all matching rows'); }
    }
  });

  assert.equal(await context.findManualPartBinDuplicate({
    source: 'manual', scanType: 'INWARD', dealerCode: '11646', auditId: 'AUD1',
    partNumber: 'PART1', binLocation: 'A1', uniqueScanId: 'new-scan'
  }), expected);
  assert.equal(findOneCalls, 1);
  assert.equal(findCalls, 0);
});

test('manual part/bin duplicate lookup retains legacy fallback for ineligible rows', async () => {
  const ineligibleUpi = { _id: 'legacy-upi', upiCode: 'UPI-1' };
  const eligible = { _id: 'valid-sku', partNumber: 'PART1', binLocation: 'A1' };
  let fullScanCalls = 0;
  const context = loadFunction('routes/sync.js', 'async function findManualPartBinDuplicate(', 'async function scanPolicyResult(', {
    isManualEntry: () => true,
    upper: value => String(value || '').trim().toUpperCase(),
    clean: value => String(value || '').trim(),
    normalizePartNumber: value => String(value || '').trim().toUpperCase(),
    upiCodeValue: row => row.upiCode || '',
    require: () => ({ activeStockTransaction: row => row._id !== 'inactive' }),
    Inventory: {
      findOne: () => ({ sort: () => ({ lean: async () => ineligibleUpi }) }),
      find: () => {
        fullScanCalls++;
        return { sort: () => ({ lean: async () => [ineligibleUpi, eligible] }) };
      }
    }
  });

  assert.equal(await context.findManualPartBinDuplicate({
    source: 'manual', scanType: 'INWARD', dealerCode: '11646', auditId: 'AUD1',
    partNumber: 'PART1', binLocation: 'A1', uniqueScanId: 'new-scan'
  }), eligible);
  assert.equal(fullScanCalls, 1);
});

test('manual smart-bin prompt reads the per-part projection instead of the dealer ledger', async () => {
  const scope = { dealerCode: '11646', auditId: 'AUD1', partNumber: 'PART1', currentBin: 'A12' };
  const projected = [{ partNumber: 'PART1', binLocation: 'C4', quantity: 1 }];
  let ensuredScope;
  let suggestionInput;
  const context = loadFunction(
    'services/PartBinLocationService.js',
    'async function getSmartBinSuggestion(',
    'async function recordPartBinLocationFromScan(',
    {
      normalizePartBinScope: () => scope,
      ensurePartBinLocations: async value => { ensuredScope = value; return projected; },
      buildSuggestionPayload: (rows, options, settings) => {
        suggestionInput = { rows, options, settings };
        return { shouldPrompt: true, existingBins: [{ binLocation: 'C4', qty: 1 }] };
      }
    }
  );

  const result = await context.getSmartBinSuggestion({
    dealerCode: '11646', auditId: 'AUD1', partNumber: 'PART1', binLocation: 'A12'
  }, { promptOnLastBin: true, settings: { allowMultipleLocations: true } });
  assert.equal(ensuredScope, scope);
  assert.equal(suggestionInput.rows, projected);
  assert.equal(JSON.stringify(suggestionInput.options), JSON.stringify({ ...scope, promptOnLastBin: true }));
  assert.equal(suggestionInput.settings.allowMultipleLocations, true);
  assert.equal(result.shouldPrompt, true);
  assert.equal(result.existingBins[0].binLocation, 'C4');
});
