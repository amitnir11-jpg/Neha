const test = require('node:test');
const assert = require('node:assert/strict');
const { dashboardValuationRows } = require('../routes/inventory');
const { summarizeAuditValuation } = require('../utils/auditValuation');

test('dashboard DLC values net physical movements and includes scanned parts without uploaded stock', () => {
  const stockRows = [{
    dealerCode: '1234', auditId: 'AUD-1', partNumber: 'P-1', dmsStock: 4,
    currentCatalogueDLC: 5, currentCatalogueMRP: 10
  }];
  const scans = [
    { dealerCode: '1234', auditId: 'AUD-1', partNumber: 'P-1', rawUpi: 'IN-1', scanType: 'INWARD', qty: 5, currentCatalogueDLC: 5, currentCatalogueMRP: 10 },
    { dealerCode: '1234', auditId: 'AUD-1', partNumber: 'P-1', rawUpi: 'OUT-1', scanType: 'OUTWARD', qty: 2, currentCatalogueDLC: 5, currentCatalogueMRP: 10 },
    { dealerCode: '1234', auditId: 'AUD-1', partNumber: 'P-1', rawUpi: 'VOID-1', scanType: 'INWARD', qty: 50, isDeleted: true },
    { dealerCode: '1234', auditId: 'AUD-1', partNumber: 'P-2', rawUpi: 'IN-2', scanType: 'INWARD', qty: 2, currentCatalogueDLC: 7, currentCatalogueMRP: 12 }
  ];

  const rows = dashboardValuationRows(stockRows, scans, new Map(), '1234', 'AUD-1');
  const summary = summarizeAuditValuation(rows);

  assert.equal(summary.totalSystemQty, 4);
  assert.equal(summary.totalPhysicalQty, 5);
  assert.equal(summary.totalDmsDlcValue, 20);
  assert.equal(summary.totalPhysicalDlcValue, 29);
  assert.equal(rows.find((row) => row.partNumber === 'P1').actualQuantity, 3);
  assert.equal(rows.find((row) => row.partNumber === 'P2').uploadedStockPresent, false);
});

