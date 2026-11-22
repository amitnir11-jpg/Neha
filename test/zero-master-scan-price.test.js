const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const { parseScannedCode } = require('../utils/scanParser');

const source = fs.readFileSync(require.resolve('../routes/sync'), 'utf8');
const start = source.indexOf('function zeroMasterBarcodePrice(');
const end = source.indexOf('async function backfillDuplicateMrp(', start);
assert.ok(start >= 0 && end > start);

function priceHarness(initial = { mrp: 0, dlc: 0 }) {
  let savedPrice = { ...initial };
  const writes = [];
  const logs = [];
  const events = [];
  const context = {
    Number,
    require: (name) => { assert.equal(name, '../utils/scanParser'); return { parseScannedCode }; },
    normalizePartNo: (value) => String(value).trim().toUpperCase(),
    upper: (value) => String(value || '').trim().toUpperCase(),
    MasterCatalogue: {
      find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [{ _id: 'catalogue-1', dealerCode: '25225', ...savedPrice }] }) }) }),
      findOneAndUpdate: (filter, update) => ({ lean: async () => {
        writes.push({ filter, update });
        if (savedPrice.dlc > 0) return null;
        savedPrice = { mrp: update.$set.mrp, dlc: update.$set.dlc };
        return { _id: 'catalogue-1', partNumber: '0005ZKCC830S', dealerCode: '25225', ...savedPrice };
      } })
    },
    ScanAuditLog: { create: async (entry) => { logs.push(entry); } },
    withDatabaseTransaction: async (work) => work(),
    invalidateCache: () => {},
    getPriceFromPartMaster: async () => ({ ...savedPrice })
  };
  vm.createContext(context);
  vm.runInContext(`${source.slice(start, end)}\nthis.check = zeroMasterBarcodePrice; this.fill = fillZeroMasterPriceFromBarcode;`, context);
  const scan = { partNumber: '0005ZKCC830S', dealerCode: '25225', uniqueScanId: 'scan-1', barcodeMRP: 250, rawScanString: 'D/GE9G0000206291/ECGSLTX9L2B2/0005ZKCC830S/000005/0000250.00/AAA/1/G/000/00' };
  const req = { user: { id: 'user-1', username: 'audit' }, io: { emit: (...args) => events.push(args) } };
  return { context, scan, req, writes, logs, events, current: () => savedPrice };
}

test('verified Hero barcode MRP fills both zero Master prices once', async () => {
  const raw = 'D/GE9G0000206291/ECGSLTX9L2B2/0005ZKCC830S/000005/0000250.00/AAA/1/G/000/00';
  const parsed = parseScannedCode(raw);
  assert.equal(parsed.partNumber, '0005ZKCC830S');
  assert.equal(parsed.mrp, 250);
  const h = priceHarness();
  h.scan.barcodeMRP = parsed.mrp;
  const zero = { price: { mrp: 0, dlc: 0 } };
  const first = await h.context.fill(h.scan, zero, h.req);
  assert.deepEqual({ mrp: first.mrp, dlc: first.dlc }, { mrp: 250, dlc: 250 });
  assert.equal(h.writes.length, 1);
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].action, 'AUTO_FILL_ZERO_MASTER_PRICE');
  assert.equal(h.events.length, 1);
  const second = await h.context.fill(h.scan, zero, h.req);
  assert.deepEqual({ mrp: second.mrp, dlc: second.dlc }, { mrp: 250, dlc: 250 });
  assert.equal(h.logs.length, 1, 'a later scan must not overwrite the first saved price');
});

test('a valid Master DLC is never changed by a barcode', async () => {
  const h = priceHarness();
  for (const price of [{ mrp: 300, dlc: 250 }, { mrp: 0, dlc: 250 }]) {
    assert.equal(h.context.check(h.scan, { price }), null);
    assert.equal(await h.context.fill(h.scan, { price }, h.req), null);
  }
  assert.equal(h.writes.length, 0);
  assert.equal(h.logs.length, 0);
});

test('a missing, zero, or invalid scanned MRP cannot fill Master prices', async () => {
  const h = priceHarness();
  for (const barcodeMRP of [null, 0, -1, 'bad', Number.POSITIVE_INFINITY]) {
    h.scan.barcodeMRP = barcodeMRP;
    assert.equal(h.context.check(h.scan, { price: { mrp: 0, dlc: 0 } }), null);
  }
  assert.equal(h.writes.length, 0);
});

 test('UPI fills missing DLC while preserving existing MRP, including the supplied sample', async () => {
 const h=priceHarness({mrp: 210, dlc: 0});
 h.scan.partNumber='88110AAHH00S';
 h.scan.rawScanString='D/GGMG0001194399/GCGY2NFAF9XA/88110AAHH00S /000001/0000160.00/AAJ/1/G/000/00';
 h.scan.barcodeMRP=160;
 const price=await h.context.fill(h.scan,{price:{mrp:210,dlc:0}},h.req);
 assert.equal(price.mrp,210); assert.equal(price.dlc,160);
 assert.equal(h.writes[0].update.$set.dlcPriceSource,'UPI_SCAN_FALLBACK');
 assert.equal(h.logs[0].oldData.mrp,210);
 assert.equal(h.logs[0].newData.dlc,160);
 });
 test('unverified amount and wrong-part barcode cannot fill DLC', () => {
 const h=priceHarness();
 h.scan.barcodeMRP=999;
 assert.equal(h.context.check(h.scan,{price:{mrp:100,dlc:0}}),null);
 h.scan.barcodeMRP=250; h.scan.partNumber='OTHER123';
 assert.equal(h.context.check(h.scan,{price:{mrp:100,dlc:0}}),null);
 });
