const assert = require('node:assert/strict');
const test = require('node:test');
const { summarizeGroups, inventoryCtes } = require('../services/DashboardSummaryService');

test('dashboard summary combines grouped scan and stock quantities without scan detail rows', () => {
  const result = summarizeGroups([
    { partNumber: 'P-1', binLocation: 'A1', movement: 'INWARD', scanQuantity: 5, physicalQuantity: 5, scanRows: 1, workshopQuantity: 0, priceSnapshot: { dlc: 10, mrp: 20 }, latestScanAt: '2026-12-29T08:00:00Z' },
    { partNumber: 'P-1', binLocation: 'A1', movement: 'OUTWARD', scanQuantity: 2, physicalQuantity: -2, scanRows: 1, workshopQuantity: 0, priceSnapshot: { dlc: 10, mrp: 20 }, latestScanAt: '2026-12-29T08:05:00Z' },
    { partNumber: 'P-2', binLocation: 'B2', movement: 'INWARD', scanQuantity: 4, physicalQuantity: 4, scanRows: 1, workshopQuantity: 0, priceSnapshot: {}, latestScanAt: '2026-12-29T08:02:00Z' }
  ], [
    { partNumber: 'P-1', dmsStock: 4, snapshot: { dlc: 10, mrp: 20 } },
    { partNumber: 'P-2', dmsStock: 4, snapshot: { dlc: 12, mrp: 24 } }
  ], new Map(), { dealerCode: 'D1', auditId: 'A1' });

  assert.equal(result.stats.totalScanRecords, 3);
  assert.equal(result.stats.totalScannedQuantity, 11);
  assert.equal(result.reconciliation.shortage, 1);
  assert.equal(result.reconciliation.matched, 1);
  assert.equal(result.reconciliation.pending, 0);
  assert.equal(result.reconciliation.totalPhysicalQty, 7);
  assert.equal(result.topBins[0].binLocation, 'B2');
  assert.equal(result.topBins[0].quantity, 4);
  assert.equal(result.topBins[0].percentage, 57.1);
});

test('dashboard SQL scopes at PostgreSQL and groups records before returning them', () => {
  const query = inventoryCtes({ dealerCode: 'D1', auditId: 'A1' }).sql;
  assert.match(query, /FROM inventories i WHERE/);
  assert.match(query, /row_number\(\) OVER/);
  assert.match(query, /PARTITION BY part, movement, identity_key/);
  assert.match(query, /"dealerCode"/);
  assert.match(query, /"auditId"/);
});
