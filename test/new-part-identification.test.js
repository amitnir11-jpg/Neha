const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeEntries, entrySource, reconciliationUploadComplete, firstRecordedReceipt } = require('../services/NewPartIdentificationService');

const entry = (id, partNumber, quantity, source, createdAt, extra = {}) => ({
  _id: id, dealerCode: '25225', auditId: 'AUD-1', partNumber, normalizedPartNumber: partNumber,
  qty: quantity, scanType: 'INWARD', status: 'ACCEPTED', scanStatus: 'ACCEPTED',
  source, createdAt, userId: `user-${id}`, binLocation: 'A01', ...extra
});
const input = overrides => ({ dealerCode: '25225', dealerName: 'Test Dealer', auditId: 'AUD-1',
  entries: [], ledger: [], masterParts: [{ partNumber: 'FOUND' }, { partNumber: 'MISSING' }],
  stockParts: [{ partNumber: 'FOUND', uploadBatchId: 'DMS-1' }], hasUpload: true,
  decisions: [], batches: [], filters: {}, ...overrides });

test('accepted inward rows aggregate per part while preserving each transaction', () => {
  const entries = [
    entry('1', 'FOUND', 1, 'barcode', '2026-10-31T01:00:00Z'),
    entry('2', 'MISSING', 2, 'manual', '2026-10-31T02:00:00Z'),
    entry('3', 'MISSING', 3, 'EXCEL_MANUAL', '2026-10-31T03:00:00Z', { uploadBatchId: 'EXL-1' }),
    entry('4', 'INVALID', 5, 'manual', '2026-10-31T04:00:00Z'),
    entry('5', 'MISSING', 4, 'manual', '2026-10-31T05:00:00Z', { isDeleted: true }),
    entry('6', 'MISSING', 4, 'manual', '2026-10-31T06:00:00Z', { scanType: 'OUTWARD' })
  ];
  const report = summarizeEntries(input({ entries, ledger: entries, batches: [{ batchId: 'EXL-1', fileName: 'stock.xlsx' }] }));
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].partNumber, 'MISSING');
  assert.equal(report.rows[0].inwardQuantity, 5);
  assert.equal(report.rows[0].transactionCount, 2);
  assert.equal(report.rows[0].firstEntryDate, '2026-10-31T02:00:00.000Z');
  assert.equal(report.rows[0].lastEntryDate, '2026-10-31T03:00:00.000Z');
  assert.equal(report.rows[0].reconciliationStatus, 'Not Found');
  assert.equal(report.summary.potentialNewQuantity, 5);
  assert.equal(report.history.get('MISSING')[1].uploadFile, 'stock.xlsx');
});

test('missing reconciliation data is Not Yet Checked, never a confirmed new part', () => {
  const report = summarizeEntries(input({ entries: [entry('1', 'MISSING', 2, 'manual', '2026-10-31T02:00:00Z')], stockParts: [], hasUpload: false }));
  assert.equal(report.rows[0].reconciliationStatus, 'Not Yet Checked');
  assert.equal(report.summary.potentialNewParts, 0);
  assert.equal(report.summary.potentialNewQuantity, 0);
  assert.equal(report.summary.notYetChecked, 1);
});

test('verification decisions are audit-scoped and leave original entry timestamp intact', () => {
  const scan = entry('1', 'MISSING', 2, 'barcode', '2026-10-31T02:00:00Z');
  const report = summarizeEntries(input({ entries: [scan], ledger: [scan], decisions: [
    { partNumber: 'MISSING', scanId: 'OTHER-AUDIT', action: 'NEW_PART_REJECTED', timestamp: '2026-10-31T03:00:00Z' },
    { partNumber: 'MISSING', scanId: 'AUD-1', action: 'NEW_PART_CONFIRMED', reason: 'Invoice checked', timestamp: '2026-10-31T04:00:00Z' }
  ] }));
  assert.equal(report.rows[0].verificationStatus, 'Confirmed');
  assert.equal(report.rows[0].firstEntryDate, '2026-10-31T02:00:00.000Z');
  assert.equal(report.rows[0].verificationReason, 'Invoice checked');
});

test('unknown historical source is not invented as barcode, manual or Excel', () => {
  assert.equal(entrySource({}), 'Unknown');
});

test('barcode, manual and Excel entries retain their distinct source', () => {
  assert.equal(entrySource({ source: 'barcode' }), 'Barcode');
  assert.equal(entrySource({ source: 'manual' }), 'Manual');
  assert.equal(entrySource({ source: 'EXCEL_MANUAL', uploadBatchId: 'B-1' }), 'Excel');
  assert.equal(entrySource({ source: 'mobile', rawQR: 'SIGNED-CODE' }), 'Barcode');
});

test('pending verification excludes rows that cannot be checked without reconciliation data', () => {
  const report = summarizeEntries(input({ entries: [entry('1', 'MISSING', 2, 'manual', '2026-10-31T02:00:00Z')], stockParts: [], hasUpload: false }));
  assert.equal(report.summary.pendingVerification, 0);
});

test('approved Excel additions retain separate transaction quantities and commit times', () => {
  const merged = entry('1', 'MISSING', 5, 'EXCEL_MANUAL', '2026-10-31T02:00:00Z', {
    uploadBatchId: 'B-1', excelContributions: [
      { batchId: 'B-1', sourceRow: 2, qty: 2 },
      { batchId: 'B-2', sourceRow: 3, qty: 3 }
    ]
  });
  const batches = [
    { batchId: 'B-1', fileName: 'first.xlsx', uploadedBy: 'u1', rows: [{ sourceRow: 2, committedAt: '2026-10-31T02:00:00Z' }] },
    { batchId: 'B-2', fileName: 'second.xlsx', uploadedBy: 'u2', rows: [{ sourceRow: 3, committedAt: '2026-10-31T04:00:00Z' }] }
  ];
  const report = summarizeEntries(input({ entries: [merged], ledger: [merged], batches }));
  assert.equal(report.rows[0].transactionCount, 2);
  assert.equal(report.rows[0].inwardQuantity, 5);
  assert.equal(report.rows[0].lastEntryDate, '2026-10-31T04:00:00.000Z');
  assert.deepEqual(report.history.get('MISSING').map(row => [row.quantity, row.userId, row.uploadFile]),
    [[2, 'u1', 'first.xlsx'], [3, 'u2', 'second.xlsx']]);
});

test('first receipt uses saved inward records and reports missing reconciliation as unchecked', async () => {
  const Inventory = require('../models/Inventory');
  const DealerStock = require('../models/DealerStock');
  const originalFind = Inventory.find;
  const originalFindOne = DealerStock.findOne;
  const saved = entry('first', 'MISSING', 1, 'barcode', '2026-10-31T02:00:00Z');
  Inventory.find = () => ({ lean: async () => [saved] });
  DealerStock.findOne = () => ({ select: () => ({ lean: async () => null }) });
  try {
    assert.deepEqual(await firstRecordedReceipt(saved), { firstRecorded: true, partNumber: 'MISSING', reconciliationStatus: 'Not Yet Checked' });
    Inventory.find = () => ({ lean: async () => [saved, entry('later', 'MISSING', 1, 'manual', '2026-10-31T03:00:00Z')] });
    assert.equal(await firstRecordedReceipt(saved), null);
  } finally {
    Inventory.find = originalFind;
    DealerStock.findOne = originalFindOne;
  }
});

test('a later complete reconciliation upload clears an earlier incomplete state', () => {
  const uploads = [
    { timestamp: '2026-11-01T09:19:12Z', newData: { auditId: 'AUD-1', skippedRows: 4 } },
    { timestamp: '2026-11-01T09:20:56Z', newData: { auditId: 'AUD-1', skippedRows: 0 } }
  ];
  assert.equal(reconciliationUploadComplete(uploads, 'AUD-1'), true);
  assert.equal(reconciliationUploadComplete(uploads.slice(0, 1), 'AUD-1'), false);
});
