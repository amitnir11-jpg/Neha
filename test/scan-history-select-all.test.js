const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const Inventory = require('../models/Inventory');
const BinTransferHistory = require('../models/BinTransferHistory');
const { findBulkInwardDependencies } = require('../services/ScanModificationService');

test('select all history loads only IDs and bounds parallel page requests', async () => {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const start = source.indexOf('async function selectedScanIdsForDelete()');
  const end = source.indexOf('function cleanupCriteriaFromForm()', start);
  assert.ok(start >= 0 && end > start, 'select-all helper should remain available');

  let active = 0;
  let maxActive = 0;
  const requestedPages = [];
  const context = {
    state: { scanHistorySelectAllMatching: true },
    URL,
    URLSearchParams,
    selectedScanIds: () => ['visible-id'],
    cleanId: value => String(value || '').trim(),
    scanHistoryQueryParams: () => new URLSearchParams('dealerCode=10720'),
    api: async url => {
      const params = new URL(url, 'https://example.test').searchParams;
      requestedPages.push(Number(params.get('page')));
      assert.equal(params.get('idsOnly'), 'true');
      assert.equal(params.get('limit'), '1000');
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setImmediate(resolve));
      active -= 1;
      const page = Number(params.get('page'));
      return {
        ids: [`id-${page}-a`, `id-${page}-b`],
        pagination: { totalPages: 4 }
      };
    }
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  const ids = await context.selectedScanIdsForDelete();

  assert.deepEqual(requestedPages, [1, 2, 3, 4]);
  assert.equal(maxActive, 3);
  assert.deepEqual(Array.from(ids), ['id-1-a', 'id-1-b', 'id-2-a', 'id-2-b', 'id-3-a', 'id-3-b', 'id-4-a', 'id-4-b']);
});

test('select-all deletion sends the complete selection to one server request', () => {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const start = source.indexOf('async function deleteSelectedScans()');
  const end = source.indexOf('async function cleanUnknownParts(', start);
  assert.ok(start >= 0 && end > start, 'scan history delete handler should remain available');
  const handler = source.slice(start, end);
  assert.match(handler, /body:\s*\{\s*ids,\s*\.\.\.deleteDetails\s*\}/);
  assert.doesNotMatch(handler, /batchSize|for\s*\(let start = 0; start < ids\.length/);
});

test('bulk scan dependency checks protect external stock and allow dependencies in the selection', async () => {
  const savedInventoryFind = Inventory.find;
  const savedTransferFind = BinTransferHistory.find;
  const inward = {
    _id: 'inward-1', dealerCode: 'D1', auditId: 'A1', partNumber: 'PART1', normalizedPartNumber: 'PART1',
    scanType: 'INWARD', binLocation: 'BIN1', qty: 1, timestamp: new Date('2026-01-01T00:00:00Z'), isDeleted: false
  };
  const outward = {
    _id: 'outward-1', dealerCode: 'D1', auditId: 'A1', partNumber: 'PART1', normalizedPartNumber: 'PART1',
    scanType: 'OUTWARD', binLocation: 'BIN1', qty: 1, timestamp: new Date('2026-01-02T00:00:00Z'),
    status: 'ACCEPTED', scanStatus: 'ACCEPTED', syncStatus: 'synced', isDeleted: false
  };
  try {
    Inventory.find = () => ({ select() { return this; }, async lean() { return [outward]; } });
    BinTransferHistory.find = () => ({ select() { return this; }, async lean() { return []; } });
    const externalDependency = await findBulkInwardDependencies([inward]);
    assert.match(externalDependency.get('inward-1')?.[0] || '', /OUTWARD scan outward-1/);

    const selectedDependency = await findBulkInwardDependencies([inward, outward]);
    assert.equal(selectedDependency.has('inward-1'), false);
  } finally {
    Inventory.find = savedInventoryFind;
    BinTransferHistory.find = savedTransferFind;
  }
});

test('history ID-only and delete-selected routes use bounded projections and IN filters', () => {
  const inventoryRoute = fs.readFileSync('routes/inventory.js', 'utf8');
  assert.match(inventoryRoute, /req\.query\.idsOnly === 'true'/);
  assert.match(inventoryRoute, /\.select\('_id'\)\.lean\(\)/);

  const adminRoute = fs.readFileSync('routes/admin.js', 'utf8');
  const routeStart = adminRoute.indexOf("router.post('/scans/delete-selected'");
  const routeEnd = adminRoute.indexOf("router.post('/scans/delete-by-parts'", routeStart);
  const route = adminRoute.slice(routeStart, routeEnd);
  assert.match(route, /softDeleteScans\(\{ _id: \{ \$in: selectedIds \} \}/);
  assert.doesNotMatch(route, /\$or:\s*\[|scanId:\s*\{ \$in: selectedIds \}/);
});
