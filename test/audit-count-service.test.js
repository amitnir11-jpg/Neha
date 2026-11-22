const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeAuditCounts, movementAfterCount, PRICE_POLICY } = require('../services/AuditCountService');
const { stockQuantitySummary } = require('../utils/stockQuantity');

test('audit counts deduplicate unique scans, preserve per-bin totals, and count only later movements', () => {
  const events = [
    { eventType: 'UNIT_CAPTURE', dealerCode: 'D1', auditId: 'A1', partNumber: 'P1', binLocation: 'A01', uniqueItemKey: 'UPI-1', dlcSnapshot: 29.22, timestamp: '2026-11-02T10:00:00Z' },
    { eventType: 'UNIT_CAPTURE', dealerCode: 'D1', auditId: 'A1', partNumber: 'P1', binLocation: 'A01', uniqueItemKey: 'UPI-1', dlcSnapshot: 29.22, timestamp: '2026-11-02T10:01:00Z' },
    { eventType: 'UNIT_CAPTURE', dealerCode: 'D1', auditId: 'A1', partNumber: 'P1', binLocation: 'A02', uniqueItemKey: 'UPI-2', dlcSnapshot: 29.22, timestamp: '2026-11-02T10:02:00Z' },
    { eventType: 'UNIT_CAPTURE', dealerCode: 'D2', auditId: 'A1', partNumber: 'P1', binLocation: 'A01', uniqueItemKey: 'UPI-3', dlcSnapshot: 99, timestamp: '2026-11-02T10:03:00Z' },
    { eventType: 'UNIT_CAPTURE', dealerCode: 'D1', auditId: 'A2', partNumber: 'P1', binLocation: 'A01', uniqueItemKey: 'UPI-4', dlcSnapshot: 99, timestamp: '2026-11-02T10:04:00Z' }
  ];
  const counts = summarizeAuditCounts(events, { dealerCode: 'D1', auditId: 'A1' });
  const count = counts.get('P1');

  assert.equal(count.auditCountedQty, 2);
  assert.equal(count.dlcSnapshot, 29.22);
  assert.equal(count.bins.length, 2);
  assert.equal(count.bins.find((bin) => bin.binLocation === 'A01').countedQty, 1);
  assert.deepEqual(movementAfterCount(count, [
    { scanType: 'OUTWARD', qty: 3, stockDeductedFromBin: 'A01', timestamp: '2026-11-02T09:59:00Z' },
    { scanType: 'OUTWARD', qty: 3, stockDeductedFromBin: 'A01', timestamp: '2026-11-02T10:01:00Z' },
    { scanType: 'FITTED', qty: 2, stockDeductedFromBin: 'A02', timestamp: '2026-11-02T10:03:00Z' }
  ]), { outwardAfterCountQty: 3, fittedAfterCountQty: 2 });
  assert.match(PRICE_POLICY, /first verified count/);
});

test('manual recount is an authoritative snapshot and later DLC changes do not alter its locked value', () => {
  const count = summarizeAuditCounts([
    { eventType: 'MANUAL_SNAPSHOT', dealerCode: 'D1', auditId: 'A1', partNumber: 'P1', binLocation: 'A01', quantity: 10, dlcSnapshot: 29.22, timestamp: '2026-11-02T10:00:00Z' },
    { eventType: 'CORRECTION', dealerCode: 'D1', auditId: 'A1', partNumber: 'P1', binLocation: 'A01', quantity: 8, dlcSnapshot: 45, timestamp: '2026-11-02T10:05:00Z' }
  ], { dealerCode: 'D1', auditId: 'A1' }).get('P1');

  assert.equal(count.auditCountedQty, 8);
  assert.equal(count.dlcSnapshot, 29.22);
  assert.equal(count.bins[0].countedAt.toISOString(), '2026-11-02T10:05:00.000Z');
});

test('outward and fitted movements after a verified count are reported separately without changing audit quantity', () => {
  const count = summarizeAuditCounts([
    { eventType: 'MANUAL_SNAPSHOT', dealerCode: 'D1', auditId: 'A1', partNumber: 'P1', binLocation: 'A01', quantity: 10, dlcSnapshot: 29.22, timestamp: '2026-11-02T10:00:00Z' }
  ], { dealerCode: 'D1', auditId: 'A1' }).get('P1');

  const afterCount = movementAfterCount(count, [
    { scanType: 'INWARD', qty: 4, binLocation: 'A01', timestamp: '2026-11-02T10:00:30Z' },
    { scanType: 'OUTWARD', qty: 3, stockDeductedFromBin: 'A01', timestamp: '2026-11-02T10:01:00Z' },
    { scanType: 'FITTED', qty: 2, stockDeductedFromBin: 'A01', timestamp: '2026-11-02T10:02:00Z' }
  ]);

  assert.equal(count.auditCountedQty, 10);
  assert.deepEqual(afterCount, { outwardAfterCountQty: 3, fittedAfterCountQty: 2 });
});

test('counting ten units then outwarding three preserves audit valuation and leaves seven current units', () => {
  const count = summarizeAuditCounts([
    { eventType: 'MANUAL_SNAPSHOT', dealerCode: 'D1', auditId: 'A1', partNumber: 'P1', binLocation: 'A01', quantity: 10, dlcSnapshot: 100, timestamp: '2026-11-02T10:00:00Z' }
  ], { dealerCode: 'D1', auditId: 'A1' }).get('P1');
  const movements = [
    { scanType: 'INWARD', qty: 10, binLocation: 'A01' },
    { scanType: 'OUTWARD', qty: 3, stockDeductedFromBin: 'A01', timestamp: '2026-11-02T10:01:00Z' }
  ];

  assert.equal(count.auditCountedQty, 10);
  assert.equal(count.auditCountedQty * count.dlcSnapshot, 1000);
  assert.deepEqual(movementAfterCount(count, movements), { outwardAfterCountQty: 3, fittedAfterCountQty: 0 });
  assert.equal(stockQuantitySummary(movements).availableQty, 7);
});

test('ordinary historical inward movements do not create an audit count', () => {
  const counts = summarizeAuditCounts([], { dealerCode: 'D1', auditId: 'A1' });
  assert.equal(counts.size, 0);
});

test('locked DLC uses the first count across bins and ignores later reversed or foreign movements', () => {
  const count = summarizeAuditCounts([
    { eventType: 'MANUAL_SNAPSHOT', dealerCode: 'D1', auditId: 'A1', partNumber: 'P1', binLocation: 'B2', quantity: 2, dlcSnapshot: 90, timestamp: '2026-11-02T11:00:00Z' },
    { eventType: 'MANUAL_SNAPSHOT', dealerCode: 'D1', auditId: 'A1', partNumber: 'P1', binLocation: 'B1', quantity: 10, dlcSnapshot: 80, timestamp: '2026-11-02T10:00:00Z' }
  ], { dealerCode: 'D1', auditId: 'A1' }).get('P1');
  assert.equal(count.auditCountedQty, 12);
  assert.equal(count.dlcSnapshot, 80);
  assert.deepEqual(movementAfterCount(count, [
    { scanType: 'OUTWARD', qty: -2, sourceBin: 'B1', scanTime: '2026-11-02T10:30:00Z' },
    { scanType: 'OUTWARD', qty: 5, sourceBin: 'B1', timestamp: '2026-11-02T10:30:00Z', isReversed: true },
    { scanType: 'FITTED', qty: 3, sourceBin: 'B2', timestamp: '2026-11-02T10:30:00Z' },
    { scanType: 'FITTED', qty: 1, sourceBin: 'B2', timestamp: '2026-11-02T11:30:00Z' },
    { scanType: 'OUTWARD', qty: 7, sourceBin: 'B1', timestamp: '2026-11-02T11:30:00Z', dealerCode: 'D2' }
  ]), { outwardAfterCountQty: 2, fittedAfterCountQty: 1 });
});
