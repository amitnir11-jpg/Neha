const test = require('node:test');
const assert = require('node:assert/strict');
const report = require('../routes/report');
const reconciliation = require('../routes/reconciliation');
const { summarizeAuditValuation } = require('../utils/auditValuation');

test('partwise audit scope includes uploaded DMS parts and scanned-only parts', () => {
  const parts = report.partwiseAuditPartNumbers(
    ['SCANNEDA', 'SCANNEDONLY'],
    [{ partNumber: 'DMS-A' }, { partNumber: 'SCANNED-A' }],
    [{ partNumber: 'UNUPLOADED-MASTER' }]
  );
  assert.deepEqual(parts.sort(), ['DMSA', 'SCANNEDA', 'SCANNEDONLY']);
});

test('dealer-stock-only table retains full audit physical totals in its summary scope', () => {
  const rows = [
    { partNumber: 'DMS-A', dmsStock: 10, actualStock: 5, dlc: 2, mrp: 3, notInDms: false, uploadedStockPresent: true },
    { partNumber: 'SCAN-ONLY', dmsStock: 0, actualStock: 3, dlc: 2, mrp: 3, notInDms: true, uploadedStockPresent: false }
  ];
  const scopes = reconciliation.reconciliationReportRowScopes(rows, { dealerStockOnly: '1' });
  assert.equal(scopes.reportRows.length, 1);
  assert.equal(scopes.summaryRows.length, 2);
  const valuation = summarizeAuditValuation(scopes.summaryRows, { stockUploadPresent: true });
  assert.equal(valuation.totalSystemQty, 10);
  assert.equal(valuation.totalPhysicalQty, 8);
  assert.equal(valuation.totalDmsDlcValue, 20);
  assert.equal(valuation.totalPhysicalDlcValue, 16);
});
