const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ExcelJS = require('exceljs');

function harness() {
  const routes = new Map();
  let batch;
  let batches = [];
  let fixtureFile;
  let ledger = [];
  let deletionBlocked = false;
  let auditBlocked = false;
  let audits = [];
  const clone = value => value == null ? value : structuredClone(value);
  const db = { excelStockUploadBatch: {
    findUnique: async ({ where }) => clone(batches.find(row => row.batchId === where.batchId || row.id === where.id)),
    findFirst: async ({ where }) => clone(batches.find(row => Object.entries(where).every(([key, value]) => row[key] === value))),
    findMany: async ({ where }) => clone(batches.filter(row => row.dealerCode === where.dealerCode && row.status !== where.status?.not)),
    create: async ({ data }) => { batch = { id: `batch-${batches.length}`, ...clone(data) }; batches.push(batch); return clone(batch); },
    update: async ({ where, data }) => { const saved = batches.find(row => row.id === where.id); Object.assign(saved, clone(data)); return clone(saved); }
  } };
  const deps = {
    express: { Router: () => Object.fromEntries(['get', 'post', 'patch', 'delete'].map(method => [method, (path, ...handlers) => routes.set(`${method} ${path}`, handlers.at(-1))])) },
    multer: Object.assign(() => ({ single: () => () => {} }), { memoryStorage: () => ({}) }),
    './auth': { requireAuth() {}, requireAdmin() {}, validateUserDealerAccess: async (_user, code) => ({ allowed: code === 'D1' }) },
    '../models/Dealer': { findOne: () => ({ lean: async () => ({ dealerName: 'Dealer One' }) }) },
    '../utils/partMasterPrice': { getPricesFromPartMaster: async (parts, dealerCode) => new Map(parts.filter(part => part === 'PART1' && dealerCode === 'D1').map(part => [part, { dlc: 10, mrp: 20, masterRecord: { partNumber: part, dealerCode, partDescription: 'Catalogue test part', source: 'MASTER_CATALOGUE' } }])) },
    '../models/Bin': { findOne: () => ({ lean: async () => ({}) }), create: async () => ({}) },
    '../models/Inventory': {
      create: async row => { ledger.push({ _id: `scan-${ledger.length}`, ...clone(row) }); },
      find: query => ({ lean: async () => clone(ledger.filter(row => (Array.isArray(query.source?.$in) ? query.source.$in.includes(row.source) : row.source === 'EXCEL_MANUAL')
        && (!query.uploadBatchId || row.uploadBatchId === query.uploadBatchId)
        && (!query.isDeleted || !row.isDeleted))) }),
      findOne: query => ({ lean: async () => clone(ledger.find(row => row._id === query._id)) }),
      findOneAndUpdate: (query, update) => ({ lean: async () => {
        const row = ledger.find(item => item._id === query._id && !item.isDeleted);
        if (!row) return null;
        Object.assign(row, clone(update.$set));
        return clone(row);
      } })
    },
    '../models/ScanAuditLog': { create: async audit => { if (auditBlocked) throw new Error('Audit storage failed'); audits.push(clone(audit)); return {}; } },
    '../utils/audit': { getActiveAudit: async () => ({ auditId: 'AUD1' }) },
    '../services/StockCalculationService': { loadPartStock: async () => {
      const bins = new Map();
      ledger.filter(row => !row.isDeleted).forEach(row => bins.set(row.binLocation, (bins.get(row.binLocation) || 0) + row.qty * (row.scanType === 'OUTWARD' ? -1 : 1)));
      return { binBreakdown: Array.from(bins, ([binLocation, availableQty]) => ({ binLocation, availableQty })) };
    } },
    '../services/prisma': { getPrismaClient: () => db, withDatabaseTransaction: async work => {
      const beforeBatch = clone(batch); const beforeBatches = clone(batches); const beforeLedger = clone(ledger); const beforeAudits = clone(audits);
      try { return await work(); } catch (error) { batches = beforeBatches; batch = batches.find(row => row.id === beforeBatch?.id); ledger = beforeLedger; audits = beforeAudits; throw error; }
    } },
    '../services/PartBinLocationService': { recordPartBinLocationFromScan: async () => {} },
    '../services/ScanModificationService': { softDeleteScans: async filter => {
      if (deletionBlocked) throw Object.assign(new Error('Dependent stock activity exists'), { status: 409 });
      const rows = ledger.filter(scan => (Array.isArray(filter._id?.$in) ? filter._id.$in.includes(scan._id) : scan._id === filter._id) && !scan.isDeleted);
      rows.forEach(row => { row.isDeleted = true; }); return { deletedCount: rows.length };
    } },
    '../utils/safeCache': { invalidateCache() {} }
  };
  const context = { require: name => deps[name] || require(name.startsWith('../') ? `../routes/${name}` : name), module: { exports: {} }, console, Buffer };
  vm.runInNewContext(fs.readFileSync('routes/excelStockUpload.js', 'utf8'), context);
  async function call(method, path, body = {}, file) {
    let output; let error; let status = 200;
    const req = { body, query: body, file, params: { batchId: body.batchId || batch?.batchId, sourceRow: body.sourceRow }, user: { id: 'u1', username: 'Auditor' }, app: { get: () => null } };
    const res = { status(code) { status = code; return this; }, json(value) { output = clone(value); return this; } };
    await routes.get(`${method} ${path}`)(req, res, value => { error = value; });
    return { status: error?.statusCode || error?.status || (error ? 500 : status), data: output, error };
  }
  async function preview() {
    if (!fixtureFile) {
      const workbook = new ExcelJS.Workbook(); const sheet = workbook.addWorksheet('Stock');
      sheet.addRow(['Part Number', 'Qty', 'Bin Location']);
      sheet.addRow(['PART1', 2, 'BIN1']); sheet.addRow(['UNKNOWN', 3, 'BIN2']);
      fixtureFile = { buffer: await workbook.xlsx.writeBuffer(), originalname: 'stock.xlsx' };
    }
    return call('post', '/preview', { dealerCode: 'D1' }, fixtureFile);
  }
  return { call, preview, batch: () => clone(batch), ledger: () => clone(ledger), audits: () => clone(audits), addManual: row => { ledger.push({ _id: `scan-${ledger.length}`, source: 'manual', scanType: 'INWARD', ...row }); }, markLedgerDeleted: index => { ledger[index].isDeleted = true; }, blockDeletion: () => { deletionBlocked = true; }, blockAudit: () => { auditBlocked = true; } };
}

test('deleting a pending upload removes it from compact history and keeps an audit receipt', async () => {
  const h = harness(); await h.preview();
  const deleted = await h.call('delete', '/batches/:batchId');
  assert.equal(deleted.status, 200); assert.equal(h.batch().status, 'DELETED');
  assert.equal(h.batch().rows.length, 2); assert.equal(h.audits()[0].action, 'DELETE');
  assert.equal((await h.call('get', '/batches', { dealerCode: 'D1' })).data.batches.length, 0);
  assert.equal((await h.call('delete', '/batches/:batchId')).status, 409);
  assert.equal((await h.preview()).status, 201);
});

test('deleting a partially committed upload removes its stock once and excludes it from history', async () => {
  const h = harness(); await h.preview(); const rows = h.batch().rows; rows[0].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  assert.equal((await h.call('delete', '/batches/:batchId')).status, 200);
  assert.equal(h.ledger()[0].isDeleted, true);
  assert.equal((await h.call('get', '/batches', { dealerCode: 'D1' })).data.batches.length, 0);
});

test('deleting an upload succeeds when some or all committed scans were already deleted', async () => {
  const h = harness(); await h.preview(); let rows = h.batch().rows;
  rows[1].partNumber = 'PART1'; rows[1].binLocation = 'BIN1';
  await h.call('patch', '/batches/:batchId/rows', { rows });
  rows = h.batch().rows; rows.forEach(row => { row.checked = true; });
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  h.markLedgerDeleted(0);
  assert.equal((await h.call('delete', '/batches/:batchId')).status, 200);
  assert.equal(h.ledger().filter(scan => !scan.isDeleted).length, 0);
  assert.equal(h.batch().status, 'DELETED');

  const h2 = harness(); await h2.preview(); const selected = h2.batch().rows; selected[0].checked = true;
  await h2.call('patch', '/batches/:batchId/rows', { rows: selected });
  await h2.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  h2.markLedgerDeleted(0);
  assert.equal((await h2.call('delete', '/batches/:batchId')).status, 200);
  assert.equal(h2.batch().status, 'DELETED');
});

test('deleting an upload accepts a previously deleted row receipt', async () => {
  const h = harness(); await h.preview(); let rows = h.batch().rows;
  rows[1].partNumber = 'PART1'; rows[1].binLocation = 'BIN1';
  await h.call('patch', '/batches/:batchId/rows', { rows });
  rows = h.batch().rows; rows.forEach(row => { row.checked = true; });
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  assert.equal((await h.call('delete', '/batches/:batchId/rows/:sourceRow', { sourceRow: 2 })).status, 200);
  assert.equal((await h.call('delete', '/batches/:batchId')).status, 200);
  assert.equal(h.ledger().filter(scan => !scan.isDeleted).length, 0);
});

test('batch deletion rolls back all stock and history changes when audit storage fails', async () => {
  const h = harness(); await h.preview(); const rows = h.batch().rows; rows[0].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  const before = h.batch(); h.blockAudit();
  assert.equal((await h.call('delete', '/batches/:batchId')).status, 500);
  assert.deepEqual(h.batch(), before); assert.notEqual(h.ledger()[0].isDeleted, true);
});

test('deleting a reversed upload archives history without deleting its original stock twice', async () => {
  const h = harness(); await h.preview(); let rows = h.batch().rows; rows[1].partNumber = 'PART1';
  await h.call('patch', '/batches/:batchId/rows', { rows }); rows = h.batch().rows; rows.forEach(row => { row.checked = true; });
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  await h.call('post', '/batches/:batchId/reverse', { dealerCode: 'D1' });
  const before = h.ledger();
  assert.equal((await h.call('delete', '/batches/:batchId')).status, 200);
  assert.deepEqual(h.ledger(), before); assert.equal(h.batch().status, 'DELETED');
});

test('dependent stock prevents whole-batch deletion without changing any receipt', async () => {
  const h = harness(); await h.preview(); const rows = h.batch().rows; rows[0].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  const before = h.batch(); h.blockDeletion();
  assert.equal((await h.call('delete', '/batches/:batchId')).status, 409);
  assert.deepEqual(h.batch(), before); assert.notEqual(h.ledger()[0].isDeleted, true);
});

test('compact history summarizes pending parts without transferring full row data', async () => {
  const h = harness(); await h.preview();
  const batch = (await h.call('get', '/batches', { dealerCode: 'D1' })).data.batches[0];
  assert.equal(batch.acceptedRows, 1); assert.equal(batch.rejectedRows, 1); assert.equal(batch.uploadedQty, 0);
  assert.equal(batch.rows, undefined);
});

test('delete removes pending rows and uploaded stock while preserving receipts', async () => {
  const h = harness(); await h.preview();
  const removed = await h.call('delete', '/batches/:batchId/rows/:sourceRow', { sourceRow: 3 });
  assert.equal(removed.status, 200); assert.equal(h.batch().rows[1].deleted, true); assert.equal(h.batch().rejectedRows, 0);
  let rows = h.batch().rows; rows[1].deleted = false; rows[1].status = 'ACCEPTED'; rows[0].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  assert.equal(h.batch().rows[1].deleted, true, 'a row patch cannot resurrect a deleted receipt');
  const committed = await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  assert.equal(committed.data.status, 'COMMITTED'); assert.equal(h.ledger().length, 1);
  assert.equal((await h.call('delete', '/batches/:batchId/rows/:sourceRow', { sourceRow: 2 })).status, 200);
  assert.equal(h.batch().status, 'CANCELLED'); assert.equal(h.batch().uploadedQty, 0); assert.equal(h.ledger()[0].isDeleted, true);
  assert.equal((await h.call('delete', '/batches/:batchId/rows/:sourceRow', { sourceRow: 2 })).status, 409);
  assert.equal((await h.preview()).status, 201, 'fully removed stock does not block a fresh sheet');
});

test('uploaded-row deletion rolls back when dependent stock exists', async () => {
  const h = harness(); await h.preview(); const rows = h.batch().rows; rows[0].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  const before = h.batch(); h.blockDeletion();
  assert.equal((await h.call('delete', '/batches/:batchId/rows/:sourceRow', { sourceRow: 2 })).status, 409);
  assert.deepEqual(h.batch(), before); assert.notEqual(h.ledger()[0].isDeleted, true);
});

test('batch reversal excludes a previously deleted uploaded row', async () => {
  const h = harness(); await h.preview(); let rows = h.batch().rows;
  rows[1].partNumber = 'PART1'; rows[1].binLocation = 'BIN1';
  await h.call('patch', '/batches/:batchId/rows', { rows }); rows = h.batch().rows; rows.forEach(row => { row.checked = true; });
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  assert.equal((await h.call('delete', '/batches/:batchId/rows/:sourceRow', { sourceRow: 2 })).status, 200);
  assert.equal(h.batch().uploadedQty, 3);
  const reversal = await h.call('post', '/batches/:batchId/reverse', { dealerCode: 'D1' });
  assert.equal(reversal.status, 200);
  assert.equal(h.ledger().filter(row => !row.isDeleted).reduce((sum, row) => sum + row.qty * (row.scanType === 'OUTWARD' ? -1 : 1), 0), 0);
});

test('manual Excel upload previews, partially commits, corrects remaining rows, and reverses stock', async () => {
  const h = harness();
  const preview = await h.preview();
  assert.equal(preview.status, 201); assert.equal(preview.data.batch.acceptedRows, 1); assert.equal(preview.data.batch.rejectedRows, 1);
  assert.equal(preview.data.batch.rows[0].checked, true, 'validated rows are ready for one-click save');
  assert.equal(preview.data.batch.rows[1].checked, false, 'rejected rows are never selected');
  assert.equal(preview.data.batch.rows[0].partDescription, 'Catalogue test part', 'upload accepts the shared catalogue lookup result');
  assert.equal(h.ledger().length, 0, 'preview must never change stock');
  let rows = h.batch().rows; rows[0].checked = true;
  assert.equal((await h.call('patch', '/batches/:batchId/rows', { rows })).status, 200);
  const first = await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  assert.equal(first.data.status, 'PARTIALLY_COMMITTED'); assert.equal(first.data.uploadedQty, 2);
  const receipt = h.batch().rows[0];
  rows = h.batch().rows; rows[1].partNumber = 'PART1'; rows[1].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  assert.equal(h.batch().rows[1].checked, false, 'correction requires fresh verification');
  assert.deepEqual(h.batch().rows[0], receipt, 'committed stock receipt remains unchanged');
  rows = h.batch().rows; rows[1].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  const second = await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  assert.equal(second.data.status, 'COMMITTED'); assert.equal(second.data.totalUploadedQty, 5); assert.equal(h.ledger().length, 2);
  assert.equal((await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' })).status, 409, 'repeat commit cannot add stock');
  const reversed = await h.call('post', '/batches/:batchId/reverse', { dealerCode: 'D1' });
  assert.equal(reversed.status, 200); assert.equal(h.batch().status, 'REVERSED');
  assert.equal(h.ledger().reduce((sum, row) => sum + row.qty * (row.scanType === 'OUTWARD' ? -1 : 1), 0), 0);
  assert.equal((await h.call('post', '/batches/:batchId/reverse', { dealerCode: 'D1' })).status, 409);
});

test('partial upload corrections keep detail and history counts consistent without changing stock', async () => {
  const h = harness(); await h.preview();
  let rows = h.batch().rows; rows[0].checked = true;
  rows[1].partNumber = 'PART1';
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  assert.equal(h.batch().acceptedRows, 2, 'accepted counts include valid unchecked rows');
  assert.equal(h.batch().uploadedQty, 2, 'only checked rows add stock');
  rows = h.batch().rows; rows[1].partNumber = 'UNKNOWN';
  await h.call('patch', '/batches/:batchId/rows', { rows });
  assert.equal(h.batch().acceptedRows, 1);
  assert.equal(h.batch().rejectedRows, 1);
  rows = h.batch().rows; rows[1].partNumber = 'PART1';
  const corrected = await h.call('patch', '/batches/:batchId/rows', { rows });
  assert.equal(corrected.status, 200);
  assert.equal(corrected.data.batch.acceptedRows, 2);
  assert.equal(corrected.data.batch.rejectedRows, 0);
  assert.equal(corrected.data.batch.uploadedQty, 2);
  assert.equal(h.ledger().length, 1);
  const history = (await h.call('get', '/batches', { dealerCode: 'D1' })).data.batches[0];
  assert.equal(history.acceptedRows, corrected.data.batch.acceptedRows);
  assert.equal(history.rejectedRows, corrected.data.batch.rejectedRows);
  assert.equal(history.uploadedQty, corrected.data.batch.uploadedQty);
  rows = h.batch().rows; rows[1].qty = 0;
  const rejected = await h.call('patch', '/batches/:batchId/rows', { rows });
  assert.equal(rejected.data.batch.acceptedRows, 1);
  assert.equal(rejected.data.batch.rejectedRows, 1);
  assert.equal(rejected.data.batch.uploadedQty, 2);
  assert.equal(h.ledger().length, 1);
});

test('row edits cannot forge upload receipts, replace original rows, or erase committed flags', async () => {
  const h = harness(); await h.preview();
  let rows = h.batch().rows; rows[0].committed = true; rows[0].checked = true; rows[0].originalPartNumber = 'FORGED';
  await h.call('patch', '/batches/:batchId/rows', { rows });
  assert.notEqual(h.batch().rows[0].committed, true); assert.equal(h.batch().rows[0].originalPartNumber, 'PART1');
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  rows = h.batch().rows; rows[0].committed = false; rows[0].correctedQty = 999;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  assert.equal(h.batch().rows[0].committed, true); assert.equal(h.batch().rows[0].qty, 2);
  rows = h.batch().rows; rows[0].qty = 999;
  assert.equal((await h.call('patch', '/batches/:batchId/rows', { rows })).status, 409);
  rows = h.batch().rows; rows[1].sourceRow = rows[0].sourceRow;
  assert.equal((await h.call('patch', '/batches/:batchId/rows', { rows })).status, 400);
  assert.equal((await h.call('patch', '/batches/:batchId/rows', { rows: [] })).status, 400);
  assert.equal((await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'OTHER' })).status, 403);
  assert.equal(h.ledger().length, 1);
});

test('multiple upload rows for the same part and bin retain cumulative stock receipts', async () => {
  const h = harness(); await h.preview();
  let rows = h.batch().rows; rows[1].partNumber = 'PART1'; rows[1].binLocation = 'BIN1';
  await h.call('patch', '/batches/:batchId/rows', { rows });
  rows = h.batch().rows; rows.forEach(row => { row.checked = true; });
  await h.call('patch', '/batches/:batchId/rows', { rows });
  const result = await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  assert.equal(result.status, 200);
  assert.deepEqual(h.batch().rows.map(row => [row.existingQty, row.finalQty]), [[0, 2], [2, 5]]);
  assert.equal((await h.call('post', '/batches/:batchId/reverse', { dealerCode: 'D1' })).status, 200);
});

test('a wrong unconfirmed sheet can be uploaded again, retaining both attempts in history', async () => {
  const h = harness();
  const first = await h.preview();
  const second = await h.preview();
  assert.equal(first.status, 201); assert.equal(second.status, 201);
  assert.notEqual(first.data.batch.batchId, second.data.batch.batchId);
  const history = await h.call('get', '/batches', { dealerCode: 'D1' });
  assert.equal(history.status, 200); assert.equal(history.data.batches.length, 2);
  assert.equal(history.data.batches[0].status, 'SUPERSEDED');
  assert.equal(history.data.batches[1].status, 'PENDING');
  assert.equal(history.data.batches[1].acceptedRows, 1); assert.equal(history.data.batches[1].rejectedRows, 1);
  assert.equal(h.ledger().length, 0);
  const rows = h.batch().rows;
  Object.assign(rows[1], { partNumber: 'PART1', qty: 7, binLocation: 'BIN9' });
  const edit = await h.call('patch', '/batches/:batchId/rows', { rows });
  assert.equal(edit.status, 200); assert.equal(edit.data.batch.acceptedRows, 2); assert.equal(edit.data.batch.rejectedRows, 0);
  assert.equal(edit.data.batch.rows[1].qty, 7); assert.equal(edit.data.batch.rows[1].binLocation, 'BIN9');
  assert.equal(edit.data.batch.rows[1].originalPartNumber, 'UNKNOWN');
  assert.equal((await h.call('get', '/batches', { dealerCode: 'OTHER' })).status, 403);
});

test('the same sheet cannot add stock twice, but can be re-uploaded after full reversal', async () => {
  const h = harness(); await h.preview();
  let rows = h.batch().rows; rows[0].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  assert.equal((await h.preview()).status, 409, 'partially committed sheet retains its duplicate guard');
  rows = h.batch().rows; rows[1].partNumber = 'PART1';
  await h.call('patch', '/batches/:batchId/rows', { rows });
  rows = h.batch().rows; rows[1].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  assert.equal((await h.preview()).status, 409, 'fully committed sheet retains its duplicate guard');
  await h.call('post', '/batches/:batchId/reverse', { dealerCode: 'D1' });
  assert.equal((await h.preview()).status, 201);
  const history = await h.call('get', '/batches', { dealerCode: 'D1' });
  assert.equal(history.data.batches[0].status, 'REVERSED');
  assert.equal(history.data.batches[1].status, 'PENDING');
});

test('selecting a sheet does not send it; Upload Sheet sends it once and refreshes history', async () => {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const nodes = new Map(); const requests = []; let historyRefreshes = 0;
  const $ = selector => {
    if (!nodes.has(selector)) nodes.set(selector, { value: '', handlers: {}, addEventListener(event, handler) { this.handlers[event] = handler; } });
    return nodes.get(selector);
  };
  const context = { $, excelSelectedFile: null, excelUploadInProgress: false, excelStockApi: '/api/excel-stock-upload',
    excelSelectedDealer: () => 'D1', excelStockNotice: () => {}, renderExcelStockBatch: () => {},
    loadExcelUploadHistory: async () => { historyRefreshes++; },
    FormData: class { append() {} }, api: async (path, options) => { requests.push({ path, options }); return { batch: { batchId: 'TEST' } }; }
  };
  vm.createContext(context);
  const start = source.indexOf("$('#excelStockFile')?.addEventListener('change'");
  vm.runInContext(source.slice(start, source.indexOf("$('#excelStockRows')?.addEventListener('change'", start)), context);
  const file = { name: 'corrected.xlsx' };
  $('#excelStockFile').handlers.change({ target: { files: [file] } });
  assert.equal(requests.length, 0); assert.equal($('#excelSelectedFileName').textContent, file.name);
  assert.equal($('#excelUploadFileBtn').disabled, false);
  await $('#excelUploadFileBtn').handlers.click();
  assert.equal(requests.length, 1); assert.equal(requests[0].path, '/api/excel-stock-upload/preview');
  assert.equal(historyRefreshes, 1); assert.equal($('#excelUploadFileBtn').disabled, true);
  await $('#excelUploadFileBtn').handlers.click();
  assert.equal(requests.length, 1, 'a second click without selecting another sheet does nothing');
});

test('upload UI presents valid and rejected rows together and disables confirmation after a closed batch', () => {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const nodes = new Map();
  const $ = selector => {
    if (!nodes.has(selector)) nodes.set(selector, { value: selector === '#excelRowsPerPage' ? '50' : '', querySelectorAll: () => [] });
    return nodes.get(selector);
  };
  const context = { $, clean: value => String(value || '').trim(), excelStockBatch: { batchId: 'EXL1', status: 'PARTIALLY_COMMITTED', rows: [
    { sourceRow: 2, partNumber: 'PART1', binLocation: 'BIN1', qty: 2, status: 'ACCEPTED', checked: true, committed: true },
    { sourceRow: 3, partNumber: 'PART2', binLocation: 'BIN2', qty: 3, status: 'ACCEPTED', checked: true },
    { sourceRow: 4, partNumber: 'UNKNOWN', binLocation: 'BIN3', qty: 1, status: 'REJECTED', reason: 'Part not found in Part Master' }
  ] }, excelStockPage: 1, excelHtml: String };
  const start = source.indexOf('const excelStockVisibleRows =');
  vm.createContext(context);
  vm.runInContext(source.slice(start, source.indexOf('const saveExcelStockRows =', start)) + '\nrenderExcelStockBatch();', context);
  assert.equal($('#excelConfirmUpload').disabled, false);
  assert.match($('#excelStockRows').innerHTML, /PART2/);
  assert.match($('#excelStockRows').innerHTML, /UNKNOWN/);
  assert.match($('#excelStockRows').innerHTML, /Needs correction/);
  $('#excelStockFilter').value = 'REJECTED';
  vm.runInContext('renderExcelStockBatch();', context);
  assert.doesNotMatch($('#excelStockRows').innerHTML, /PART2/);
  assert.match($('#excelStockRows').innerHTML, /UNKNOWN/);
  context.excelStockBatch.status = 'REVERSED';
  vm.runInContext('renderExcelStockBatch();', context);
  assert.equal($('#excelConfirmUpload').disabled, true);
  const html = fs.readFileSync('public/Daksh.html', 'utf8');
  assert.equal((html.match(/id="excelStockRows"/g) || []).length, 1);
  assert.equal((html.match(/id="excelInvalidPartsCount"/g) || []).length, 1);
  assert.match($('#excelStockRows').innerHTML, /data-excel-check/);
  assert.equal($('#excelReviewStatus').textContent, 'Reversed');
});

test('saving selected valid upload rows refreshes Recent Scan History', async () => {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const nodes = new Map(); const requests = []; let refreshed = 0;
  const $ = selector => {
    if (!nodes.has(selector)) nodes.set(selector, { handlers: {}, addEventListener(event, handler) { this.handlers[event] = handler; } });
    return nodes.get(selector);
  };
  const context = { $, window: { confirm: () => true }, state: { scanHistoryPage: 3 }, console,
    excelStockApi: '/api/excel-stock-upload', excelStockBatch: { batchId: 'EXL1', dealerCode: 'D1', rows: [
      { sourceRow: 2, status: 'ACCEPTED', checked: true, qty: 2 },
      { sourceRow: 3, status: 'REJECTED', checked: false, qty: 1 }
    ] },
    excelSelectedDealer: () => 'D1', renderExcelStockBatch: () => {}, loadExcelUploadHistory: async () => {},
    loadScanHistory: async () => { refreshed++; }, refreshScanViewsSoon: () => {}, excelStockNotice: () => {},
    api: async path => { requests.push(path); return path.endsWith('/confirm')
      ? { acceptedRows: 1, uploadedQty: 2, rejectedRows: 1 }
      : { batch: { batchId: 'EXL1', dealerCode: 'D1', rows: [] } }; }
  };
  vm.createContext(context);
  const start = source.indexOf("$('#excelConfirmUpload')?.addEventListener('click'");
  vm.runInContext(source.slice(start, source.indexOf("$('#excelEditPart')?.addEventListener('input'", start)), context);
  await $('#excelConfirmUpload').handlers.click();
  assert.deepEqual(requests, ['/api/excel-stock-upload/batches/EXL1/confirm', '/api/excel-stock-upload/batches/EXL1']);
  assert.equal(refreshed, 1);
  assert.equal(context.state.scanHistoryPage, 1);
});

test('CSV preview stays draft-only and applies the same part-master validation', async () => {
  const h = harness();
  const file = { originalname: 'dealer-stock.csv', buffer: Buffer.from('Part Number,Qty,Bin Location\nPART1,4,BIN1\nUNKNOWN,2,BIN2\n') };
  const result = await h.call('post', '/preview', { dealerCode: 'D1' }, file);
  assert.equal(result.status, 201);
  assert.equal(result.data.batch.validationSummary.validRows, 1);
  assert.equal(result.data.batch.validationSummary.invalidPartRows, 1);
  assert.equal(h.ledger().length, 0, 'validation does not save inventory');
});

test('same part and bin with a different quantity remains a valid separate stock entry', async () => {
  const h = harness(); await h.preview();
  const rows = h.batch().rows;
  rows[1].partNumber = 'PART1'; rows[1].binLocation = 'BIN1';
  const result = await h.call('patch', '/batches/:batchId/rows', { rows });
  assert.equal(result.status, 200);
  assert.equal(result.data.batch.rows[1].validationStatus, 'VALID');
  assert.equal(result.data.batch.rows[1].status, 'ACCEPTED');
  assert.equal(result.data.batch.validationSummary.duplicateRows, 0);
});

test('reuploaded exact part, quantity and bin requires review, then merges into one scan record', async () => {
  const h = harness(); await h.preview(); const first = h.batch().rows;
  first[0].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows: first });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  const originalBatchId = h.batch().batchId;
  const workbook = new ExcelJS.Workbook(); const sheet = workbook.addWorksheet('Stock');
  sheet.addRow(['Part Number', 'Qty', 'Bin Location']); sheet.addRow(['PART1', 2, 'BIN1']); sheet.addRow(['UNKNOWN', 1, 'BIN2']);
  const file = { buffer: await workbook.xlsx.writeBuffer(), originalname: 'stock-with-added-row.xlsx' };
  const repeat = await h.call('post', '/preview', { dealerCode: 'D1' }, file);
  assert.equal(repeat.status, 201);
  assert.equal(repeat.data.batch.rows[0].validationStatus, 'DUPLICATE_STOCK');
  assert.equal(repeat.data.batch.rows[0].status, 'REJECTED');
  assert.equal(repeat.data.batch.rows[0].checked, false);
  assert.match(repeat.data.batch.rows[0].reason, /Already uploaded/);
  assert.equal((await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' })).status, 400);
  const approved = h.batch().rows; approved[0].duplicateAcknowledged = true; approved[0].checked = true;
  const review = await h.call('patch', '/batches/:batchId/rows', { rows: approved });
  assert.equal(review.data.batch.rows[0].validationStatus, 'APPROVED_ADDITIONAL_QTY');
  assert.equal(review.data.batch.rows[0].status, 'ACCEPTED');
  assert.equal((await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' })).status, 200);
  assert.equal(h.ledger().length, 1, 'approved duplicate must update the original scan, not create another');
  assert.equal(h.ledger()[0].qty, 4);
  assert.equal(h.ledger()[0].uploadBatchId, originalBatchId);
  assert.equal(h.batch().rows[0].mergedIntoInventoryId, h.ledger()[0]._id);
  assert.equal((await h.call('delete', '/batches/:batchId')).status, 200);
  assert.equal(h.ledger()[0].qty, 2, 'deleting the later upload removes only its added quantity');
  assert.equal(h.ledger()[0].isDeleted, undefined);
});

test('a combined scan retains later upload stock if the original upload is deleted', async () => {
  const h = harness(); await h.preview(); let rows = h.batch().rows; rows[0].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  const firstBatchId = h.batch().batchId;
  const workbook = new ExcelJS.Workbook(); const sheet = workbook.addWorksheet('Stock');
  sheet.addRow(['Part Number', 'Qty', 'Bin Location']); sheet.addRow(['PART1', 2, 'BIN1']); sheet.addRow(['UNKNOWN', 4, 'BIN2']);
  await h.call('post', '/preview', { dealerCode: 'D1' }, { buffer: await workbook.xlsx.writeBuffer(), originalname: 'second.xlsx' });
  rows = h.batch().rows; rows[0].duplicateAcknowledged = true; rows[0].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  assert.equal(h.ledger()[0].qty, 4);
  assert.equal((await h.call('delete', '/batches/:batchId', { batchId: firstBatchId })).status, 200);
  assert.equal(h.ledger().length, 1);
  assert.equal(h.ledger()[0].qty, 2);
  assert.equal(h.ledger()[0].isDeleted, undefined);
  const thirdWorkbook = new ExcelJS.Workbook(); const thirdSheet = thirdWorkbook.addWorksheet('Stock');
  thirdSheet.addRow(['Part Number', 'Qty', 'Bin Location']); thirdSheet.addRow(['PART1', 2, 'BIN1']); thirdSheet.addRow(['UNKNOWN', 5, 'BIN2']);
  const third = await h.call('post', '/preview', { dealerCode: 'D1' }, { buffer: await thirdWorkbook.xlsx.writeBuffer(), originalname: 'third.xlsx' });
  assert.equal(third.data.batch.rows[0].validationStatus, 'DUPLICATE_STOCK', 'the still-active merged contribution must block another identical upload');
});

test('an exact duplicate in the same sheet is not selected by default', async () => {
  const h = harness(); const workbook = new ExcelJS.Workbook(); const sheet = workbook.addWorksheet('Stock');
  sheet.addRow(['Part Number', 'Qty', 'Bin Location']); sheet.addRow(['PART1', 2, 'BIN1']); sheet.addRow(['PART1', 2, 'BIN1']);
  const result = await h.call('post', '/preview', { dealerCode: 'D1' }, { buffer: await workbook.xlsx.writeBuffer(), originalname: 'twice.xlsx' });
  assert.equal(result.data.batch.rows[0].status, 'ACCEPTED');
  assert.equal(result.data.batch.rows[1].validationStatus, 'DUPLICATE_STOCK');
  assert.equal(result.data.batch.rows[1].checked, false);
});

test('an exact manual scan is reviewed and additional Excel quantity updates that record', async () => {
  const h = harness(); h.addManual({ dealerCode: 'D1', auditId: 'AUD1', partNumber: 'PART1', normalizedPartNumber: 'PART1', binLocation: 'BIN1', qty: 2, quantity: 2, remainingQty: 2 });
  const preview = await h.preview();
  assert.equal(preview.data.batch.rows[0].validationStatus, 'DUPLICATE_STOCK');
  const rows = h.batch().rows; rows[0].duplicateAcknowledged = true; rows[0].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  assert.equal((await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' })).status, 200);
  assert.equal(h.ledger().length, 1);
  assert.equal(h.ledger()[0].source, 'manual');
  assert.equal(h.ledger()[0].qty, 4);
  assert.equal((await h.call('delete', '/batches/:batchId')).status, 200);
  assert.equal(h.ledger()[0].qty, 2);
});

test('a combined upload can be reversed using its saved quantity receipt', async () => {
  const h = harness(); await h.preview(); let rows = h.batch().rows; rows[0].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  const workbook = new ExcelJS.Workbook(); const sheet = workbook.addWorksheet('Stock');
  sheet.addRow(['Part Number', 'Qty', 'Bin Location']); sheet.addRow(['PART1', 2, 'BIN1']);
  await h.call('post', '/preview', { dealerCode: 'D1' }, { buffer: await workbook.xlsx.writeBuffer(), originalname: 'additional.xlsx' });
  rows = h.batch().rows; rows[0].duplicateAcknowledged = true; rows[0].checked = true;
  await h.call('patch', '/batches/:batchId/rows', { rows });
  await h.call('post', '/batches/:batchId/confirm', { dealerCode: 'D1' });
  assert.equal(h.batch().status, 'COMMITTED');
  const reversal = await h.call('post', '/batches/:batchId/reverse', { dealerCode: 'D1' });
  assert.equal(reversal.status, 200);
  assert.equal(reversal.data.reversedQty, 2);
  assert.equal(h.batch().status, 'REVERSED');
  assert.equal(h.ledger()[0].qty, 4);
  assert.equal(h.ledger()[1].scanType, 'OUTWARD');
});
