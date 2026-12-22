const test = require('node:test');
const assert = require('node:assert/strict');
const { ensureActiveDealerBin, syncBinsWithCurrentStock } = require('../services/DealerBinService');
const fs = require('node:fs');
const { visibleInBinManagement } = require('../services/CentralBinService');

function binModel(rows = []) {
  const records = new Map(rows.map(row => [`${row.dealerCode}:${row.binCode}`, { ...row }]));
  const keyFor = filter => `${filter.dealerCode}:${filter.binCode}`;
  return {
    records,
    findOne(filter) {
      return { lean: async () => records.get(keyFor(filter)) || null };
    },
    find(filter = {}) {
      const expected = filter.binCode?.$in;
      const rowsForDealer = Array.from(records.values()).filter((row) => row.dealerCode === filter.dealerCode
        && (!expected || expected.includes(row.binCode)));
      return { lean: async () => rowsForDealer.map((row) => ({ ...row })) };
    },
    async updateOne(filter, update) {
      const row = Array.from(records.values()).find((item) => String(item._id) === String(filter._id) && item.dealerCode === filter.dealerCode);
      if (row) Object.assign(row, update.$set);
      return { modifiedCount: row ? 1 : 0 };
    },
    findOneAndUpdate(filter, update) {
      const key = keyFor(filter);
      const row = records.get(key);
      if (!row) return { lean: async () => null };
      Object.assign(row, update.$set);
      return { lean: async () => ({ ...row }) };
    },
    async create(row) {
      const normalized = { ...row };
      records.set(`${row.dealerCode}:${row.binCode}`, normalized);
      return normalized;
    }
  };
}

const directTransaction = work => work();

test('an active Bin Master record is valid for the requested dealer', async () => {
  const Bin = binModel([{ dealerCode: '11646', binCode: '2', binName: '2', active: true }]);
  const result = await ensureActiveDealerBin('11646', ' 2 ', { Bin, withDatabaseTransaction: directTransaction });
  assert.deepEqual(result, {
    bin: { dealerCode: '11646', binCode: '2', binName: '2', active: true },
    created: false,
    reactivated: false
  });
});

test('an explicit inward entry creates a missing bin only for the requested dealer', async () => {
  const Bin = binModel();
  const result = await ensureActiveDealerBin('11646', ' 2 ', { Bin, createForInward: true });
  assert.equal(result.created, true);
  assert.deepEqual(result.bin, {
    dealerCode: '11646', binCode: '2', binName: '2', active: true
  });
  assert.equal(Bin.records.size, 1);
});

test('simultaneous explicit inward requests for one bin converge on one dealer bin', async () => {
  const Bin = binModel();
  Bin.create = async row => {
    const key = `${row.dealerCode}:${row.binCode}`;
    if (Bin.records.has(key)) throw Object.assign(new Error('unique dealer/bin key'), { code: 'P2002' });
    await Promise.resolve();
    if (Bin.records.has(key)) throw Object.assign(new Error('unique dealer/bin key'), { code: 'P2002' });
    const value = { ...row };
    Bin.records.set(key, value);
    return value;
  };
  const results = await Promise.all([
    ensureActiveDealerBin('11646', 'A5', { Bin, createForInward: true }),
    ensureActiveDealerBin('11646', 'A5', { Bin, createForInward: true })
  ]);
  assert.equal(Bin.records.size, 1);
  assert.ok(results.every(result => result.bin.binCode === 'A5'));
  assert.equal(results.filter(result => result.created).length, 1);
});

test('non-explicit callers cannot create bins from scanner input', async () => {
  const Bin = binModel();
  await assert.rejects(() => ensureActiveDealerBin('11646', ' 2 ', { Bin }), {
    code: 'BIN_NOT_AUTHORIZED', status: 422
  });
  await assert.rejects(() => ensureActiveDealerBin('11646', ' 2 ', { Bin }), {
    message: 'Bin 2 does not exist for dealer 11646. Tap Create Bin if permitted, or add it in Bin Master / Sequence Creation.'
  });
  assert.equal(Bin.records.size, 0);
});

test('an inactive Bin Master record is restored by an intentional inward scan', async () => {
  const Bin = binModel([{ dealerCode: '11646', binCode: '2', binName: 'Bin 2', active: false }]);
  const result = await ensureActiveDealerBin('11646', '2', { Bin, reactivateForInward: true });
  assert.equal(result.reactivated, true);
  assert.equal(Bin.records.get('11646:2').active, true);
});

test('an inactive existing bin can reactivate only for a deliberate inward scan', async () => {
  const Bin = binModel([{ _id: 'bin-2', dealerCode: '11646', binCode: '2', binName: 'Bin 2', active: false }]);
  const result = await ensureActiveDealerBin('11646', '2', { Bin, reactivateForInward: true });
  assert.equal(result.reactivated, true);
  assert.equal(Bin.records.get('11646:2').active, true);
});

test('an archived empty bin is restored when it is selected for an inward scan', async () => {
  const Bin = binModel([{ _id: 'bin-3', dealerCode: '11646', binCode: '3', binName: 'Bin 3', active: false, isArchived: true }]);
  const result = await ensureActiveDealerBin('11646', '3', { Bin, reactivateForInward: true });
  assert.equal(result.reactivated, true);
  assert.equal(Bin.records.get('11646:3').active, true);
  assert.equal(Bin.records.get('11646:3').isArchived, false);
});

test('a bin belonging only to another dealer is rejected', async () => {
  const Bin = binModel([{ dealerCode: 'OTHER', binCode: '2', binName: '2', active: true }]);
  await assert.rejects(() => ensureActiveDealerBin('11646', '2', { Bin, withDatabaseTransaction: directTransaction }), {
    code: 'BIN_NOT_AUTHORIZED', status: 422
  });
  assert.equal(Bin.records.size, 1);
});

test('a stock refresh does not deactivate an authorized empty bin', async () => {
  const Bin = binModel([
    { _id: 'a1', dealerCode: '11646', binCode: 'A1', active: true },
    { _id: 'a2', dealerCode: '11646', binCode: 'A2', active: true },
    { _id: 'a3', dealerCode: '11646', binCode: 'A3', active: false }
  ]);
  const result = await syncBinsWithCurrentStock('11646', [], {
    Bin,
    getInventorySnapshot: async () => ({ scope: { auditStatus: 'ACTIVE' }, binBreakdown: [{ binLocation: 'A1', availableQty: 3 }] })
  });
  assert.deepEqual(result.deactivated, []);
  assert.deepEqual(result.activated, []);
  assert.equal(Bin.records.get('11646:A1').active, true);
  assert.equal(Bin.records.get('11646:A2').active, true);
  assert.equal(Bin.records.get('11646:A3').active, false);
});

test('Bin Management keeps inactive bins visible but hides bins archived after deletion', () => {
  assert.equal(visibleInBinManagement({ binCode: 'A01', active: false }, { includeInactive: true }), true);
  assert.equal(visibleInBinManagement({ binCode: 'A01', active: false, isArchived: true }, { includeInactive: true }), false);
  const source = fs.readFileSync('services/CentralBinService.js', 'utf8');
  assert.match(source, /function visibleInBinManagement\(row, options = \{\}\)/);
  const ui = fs.readFileSync('public/ui.js', 'utf8');
  assert.match(ui, /function binDeleteToast\(data = \{\}, fallbackCount = 0\)/);
  assert.match(ui, /archived with historical records retained/);
});
