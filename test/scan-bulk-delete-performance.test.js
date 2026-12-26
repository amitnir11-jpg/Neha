const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const vm = require('node:vm');
const { assertScanModificationAccess } = require('../utils/scanModificationAccess');
const tracking = require('../utils/transactionTracking');

function matches(row, filter) {
  return Object.entries(filter).every(([key, value]) => {
    if (key === '$or') return value.some(part => matches(row, part));
    if (key === '$and') return value.every(part => matches(row, part));
    if (value && typeof value === 'object' && '$in' in value) return value.$in.includes(row[key]);
    if (value && typeof value === 'object' && '$ne' in value) return row[key] !== value.$ne;
    return value === null ? row[key] == null : row[key] === value;
  });
}

function fixture(i, dealerCode = 'TEST-A') {
  return { _id: 'scan-' + i, id: 'scan-' + i, scanId: 'S-' + i, dealerCode, auditId: 'AUDIT',
    normalizedPartNumber: 'P' + (i % 3474), partNumber: 'P' + (i % 3474), scanType: 'INWARD',
    binLocation: 'A1', qty: 1, timestamp: new Date('2026-12-20T00:00:00Z'),
    status: 'ACCEPTED', scanStatus: 'ACCEPTED', syncStatus: 'synced', isDeleted: false, deletedAt: null };
}

function serviceHarness(original, opts = {}) {
  const counts = { reads: 0, transfers: 0, updates: 0, auditBatches: 0, projectionBatches: 0, cache: 0 };
  const committed = new Map(original.map(row => [row._id, { ...row }]));
  const log = [], events = [];
  let stage, stagedAudits, callbacks, inTx = false;
  const Inventory = {
    find(filter) {
      counts.reads++;
      return { lean: async () => [...stage.values()].filter(row => matches(row, filter)).map(row => ({ ...row })) };
    },
    findOneAndUpdate() { assert.fail('Bulk deletion must not update one row at a time'); }
  };
  const db = {
    $executeRaw: async () => 0,
    $queryRaw: async ({ strings, values }) => {
      const query = strings.join('?');
      if (query.includes('set_config')) return [{ set_config: 'ok' }];
      if (query.includes('pg_try_advisory_xact_lock')) return [{ locked: !opts.busy }];
      assert.match(query, /UPDATE "inventories"/);
      assert.match(query, /i\."dealerCode" = c\.dealer/);
      assert.match(query, /i\."isDeleted" = false/);
      counts.updates++;
      const patch = JSON.parse(values.find(value => typeof value === 'string' && value.startsWith('[')));
      assert.ok(patch.length <= 250);
      return patch.map(change => {
        const row = stage.get(change.id);
        assert.equal(row.dealerCode, change.dealer);
        stage.set(change.id, { ...row, ...change.patch });
        return { id: change.id };
      });
    },
    partBinLocation: { deleteMany: async ({ where }) => {
      counts.projectionBatches++;
      assert.equal(where.dealerCode, 'TEST-A');
      assert.equal(where.auditId, 'AUDIT');
      return { count: 1 };
    } }
  };
  const dependencies = {
    '../models/Inventory': Inventory,
    '../models/ScanAuditLog': { createManyStrict: async rows => {
      counts.auditBatches++;
      if (opts.failAudit) throw new Error('simulated audit insertion failure');
      stagedAudits.push(...rows);
      return { count: rows.length };
    }, create() { assert.fail('Audit writes must be batched'); } },
    '../models/AuditLog': {},
    '../models/BinTransferHistory': { find(filter) {
      counts.transfers++;
      return { lean: async () => (opts.transfers || []).filter(row => matches(row, filter)) };
    } },
    '../utils/scanModificationAccess': { assertScanModificationAccess },
    '../utils/inventoryMovementState': { upiCodeValue: row => row.upiCode || '', activeInventoryValue: () => true, remainingQtyValue: () => 1 },
    '../utils/stockQuantity': { stockMovementType: row => row.scanType, stockMovementBin: row => row.binLocation,
      activeStockTransaction: row => !row.isDeleted && !row.deletedAt && row.isDuplicate !== true },
    '../utils/safeCache': { invalidateCache: () => counts.cache++ },
    '../utils/transactionTracking': tracking,
    './DealerBinService': { syncBinsWithCurrentStock: async () => {} },
    './prisma': {
      Prisma: { sql: (strings, ...values) => ({ strings, values }) },
      getPrismaClient: () => db,
      inDatabaseTransaction: () => inTx,
      withDatabaseTransaction: async work => {
        inTx = true;
        stage = new Map([...committed].map(([id, row]) => [id, { ...row }]));
        stagedAudits = [];
        callbacks = [];
        let result;
        try {
          result = await work(db);
          for (const [id, row] of stage) committed.set(id, row);
          log.push(...stagedAudits);
        } finally { inTx = false; }
        for (const cb of callbacks) await cb();
        return result;
      },
      afterDatabaseCommit: cb => callbacks.push(cb)
    }
  };
  // Use the actual service code with only persistence mocked. This test cannot
  // accidentally connect to a customer's DB, and does not require npm install.
  const file = path.join(__dirname, '../services/ScanModificationService.js');
  const mod = { exports: {} };
  const localRequire = name => {
    if (Object.hasOwn(dependencies, name)) return dependencies[name];
    throw new Error('Unexpected dependency: ' + name);
  };
  vm.runInThisContext(Module.wrap(fs.readFileSync(file, 'utf8')), { filename: file })(
    mod.exports, localRequire, mod, file, path.dirname(file));
  const req = { activeDealerId: 'TEST-A', body: { reason: 'Audit correction' },
    user: { id: 'admin-1', username: 'operator', name: 'QA', role: 'super_admin' },
    io: { emit(event, payload) { events.push({ event, payload }); } } };
  return { service: mod.exports, req, counts, committed, log, events };
}

test('8,361 scans archive with bounded set-based writes, one cache invalidation and one deletion notice', async () => {
  const records = Array.from({ length: 8361 }, (_, i) => fixture(i));
  const other = fixture(10000, 'OTHER-DEALER');
  const h = serviceHarness([...records, other]);
  const result = await h.service.softDeleteScans({ dealerCode: 'TEST-A', _id: { $in: records.map(r => r._id) } }, h.req);
  assert.equal(result.deletedCount, 8361);
  assert.equal(h.counts.updates, Math.ceil(8361 / 250));
  assert.equal(h.counts.auditBatches, h.counts.updates);
  assert.ok(h.counts.reads <= 1 + Math.ceil(3474 / 250));
  assert.equal(h.counts.projectionBatches, Math.ceil(3474 / 250));
  assert.equal(h.counts.cache, 1);
  assert.equal(h.log.length, 8361);
  const saved = h.committed.get('scan-0');
  assert.equal(saved.isDeleted, true);
  assert.equal(saved.preDeleteStatus, 'ACCEPTED');
  assert.equal(saved.deletedBy, 'admin-1');
  assert.equal(saved.remainingQty, 0);
  assert.equal(h.log[0].oldData.isDeleted, false);
  assert.equal(h.log[0].newData.isDeleted, true);
  assert.equal(h.log[0].reason, 'Audit correction');
  assert.equal(h.committed.get(other._id).isDeleted, false);
  assert.equal(h.events.filter(e => e.event === 'scan:deleted').length, 1);
  assert.equal(h.events.length, 3);
  assert.equal(h.events[0].payload.count, 8361);
  assert.equal(h.events[0].payload.scans, undefined);
});

test('an unselected outward or bin transfer blocks the entire bulk deletion', async () => {
  const records = Array.from({ length: 500 }, (_, i) => fixture(i));
  const outward = { ...fixture(10000), normalizedPartNumber: 'P0', partNumber: 'P0',
    scanType: 'OUTWARD', timestamp: new Date('2026-12-21T00:00:00Z') };
  const h = serviceHarness([...records, outward]);
  await assert.rejects(h.service.softDeleteScans({ _id: { $in: records.map(r => r._id) } }, h.req),
    e => e.status === 409 && /dependent stock activity/.test(e.message));
  assert.equal(h.counts.updates, 0);
  assert.equal(h.events.length, 0);
  const history = serviceHarness(records, { transfers: [{ _id: 'TRANSFER', dealerCode: 'TEST-A', auditId: 'AUDIT',
    partNumber: 'P0', fromBin: 'A1', toBin: 'B1', transferredAt: new Date('2026-12-21T00:00:00Z') }] });
  await assert.rejects(history.service.softDeleteScans({ dealerCode: 'TEST-A' }, history.req), /dependent stock activity/);
  assert.equal(history.counts.updates, 0);
});

test('dependent scans selected together are validated across the original browser batch boundary', async () => {
  const records = Array.from({ length: 501 }, (_, i) => fixture(i));
  records[500] = { ...records[500], normalizedPartNumber: 'P0', partNumber: 'P0', scanType: 'OUTWARD', timestamp: new Date('2026-12-21T00:00:00Z') };
  const h = serviceHarness(records);
  const result = await h.service.softDeleteScans({ dealerCode: 'TEST-A' }, h.req);
  assert.equal(result.deletedCount, 501);
});

test('audit failure rolls the transaction back with no misleading success event', async () => {
  const h = serviceHarness(Array.from({ length: 500 }, (_, i) => fixture(i)), { failAudit: true });
  await assert.rejects(h.service.softDeleteScans({ dealerCode: 'TEST-A' }, h.req), /audit insertion failure/);
  assert.ok([...h.committed.values()].every(row => !row.isDeleted));
  assert.equal(h.events.length, 0);
  assert.equal(h.log.length, 0);
});

test('concurrent dealer deletion and merged Excel history cannot cause partial writes', async () => {
  const records = Array.from({ length: 500 }, (_, i) => fixture(i));
  const busy = serviceHarness(records, { busy: true });
  await assert.rejects(busy.service.softDeleteScans({ dealerCode: 'TEST-A' }, busy.req), /Another deletion/);
  assert.equal(busy.counts.updates, 0);
  records[10].excelContributions = [{ id: '1' }, { id: '2' }];
  const merged = serviceHarness(records);
  await assert.rejects(merged.service.softDeleteScans({ dealerCode: 'TEST-A' }, merged.req), /multiple Excel uploads/);
  assert.equal(merged.counts.updates, 0);
});

test('select-all uses an IDs-only lookup and one request; the UI clears only server-confirmed records', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/ui.js'), 'utf8');
  const first = source.slice(source.indexOf('  async function selectedScanIdsForDelete()'), source.indexOf('  function cleanupCriteriaFromForm()'));
  const second = source.slice(source.indexOf('  let scanHistoryDeleteInProgress = false;'), source.indexOf('  async function cleanUnknownParts('));
  const selected = Array.from({ length: 8361 }, (_, i) => 'row-' + i);
  const confirmed = [{ _id: 'row-1' }, { _id: 'row-2' }];
  const requests = [], removed = [], messages = [];
  const button = { textContent: 'Delete', disabled: false };
  let reads = 0;
  const context = {
    state: { scanHistorySelectAllMatching: true },
    cleanDealerCode: x => x, activeDealerId: () => 'TEST-A', dealerContextVersion: 0,
    scanHistoryQueryParams: () => new URLSearchParams('dealerCode=TEST-A&page=7&limit=10&bin=A1'),
    selectedScanIds: () => [], confirmDeleteAction: async () => true, lastDeleteDetails: () => ({ reason: 'test' }),
    api: async (url, options) => {
      requests.push([url, options]);
      if (url.startsWith('/api/scans/history?')) return { ids: selected };
      return { deletedCount: confirmed.length, deleted: confirmed };
    },
    removeScanHistoryRecords: rows => removed.push(...rows),
    $: selector => selector === '#scanHistoryDeleteSelectedBtn' ? button : null,
    loadScanHistory: async () => { reads++; },
    markReportsStale() {}, queueReconciliationRefresh() {}, clearTimeout() {}, toast: message => messages.push(message),
    deleteFailureError: error => error, URLSearchParams
  };
  vm.createContext(context);
  vm.runInContext(first + second, context);
  await Promise.all([context.deleteSelectedScans(), context.deleteSelectedScans()]);
  assert.equal(requests.length, 2);
  assert.match(requests[0][0], /idsOnly=1/);
  assert.doesNotMatch(requests[0][0], /page=|limit=/);
  assert.equal(requests[1][1].body.ids.length, 8361);
  assert.equal(requests[1][1].body.dealerCode, 'TEST-A');
  assert.equal(requests[1][1].body.idType, 'database');
  assert.deepEqual(removed, confirmed);
  assert.equal(reads, 1);
  assert.equal(button.disabled, false);
  assert.match(messages[0], /2 scan\(s\) deleted on the server/);
});

test('permanent cleanup removes bin references before bins and retains normal bin safeguards', () => {
  const service = fs.readFileSync(path.join(__dirname, '../services/PermanentDealerCleanupService.js'), 'utf8');
  const migration = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261226093000_bounded_dealer_cleanup/migration.sql'), 'utf8');
  const tableList = service.match(/const DEALER_DATA_MODELS = \[([\s\S]+?)\];/)[1];
  for (const table of ['Inventory', 'Scan', 'PartBinLocation', 'AuditCountEvent', 'LocalPartEntry', 'ExcelStockUploadBatch']) {
    assert.ok(tableList.indexOf("'" + table + "'") < tableList.indexOf("'Bin'"));
  }
  assert.match(service, /daksh_prepare_permanent_bin_cleanup/);
  assert.match(service, /set_config\('lock_timeout', '3s', true\)/);
  assert.match(migration, /current_setting\('app.dealer_cleanup_bins_ready', true\)/);
  assert.match(migration, /daksh_bin_has_live_stock/);
  assert.match(migration, /daksh_bin_has_pending_refs/);
  assert.match(migration, /daksh_bin_has_history/);
  assert.doesNotMatch(migration, /DISABLE TRIGGER|DROP CONSTRAINT|TRUNCATE/i);
});
