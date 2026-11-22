const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateQuotation } = require('../services/QuotationService');

test('minimum fee quotation uses the documented ₹15 lakh commercial calculation', () => {
  const quote = calculateQuotation({ estimatedStockValue: 1500000, rate: 1.5, minimumAuditFee: 25000, gstRate: 18, advanceRate: 75 });
  assert.deepEqual(quote, { hasEstimatedStockValue: true, estimatedStockValue: 1500000, rate: 1.5, rateLabel: 'Negotiated rate', percentageFee: 22500, minimumAuditFee: 25000, minimumFeeApplied: true, auditFee: 25000, gstRate: 18, gst: 4500, fixedExpenses: 0, total: 29500, advanceRate: 75, advanceAmount: 22125, balanceAmount: 7375, expensesAtActuals: true });
});

test('blank stock value is a rate-only quotation with no fabricated total', () => {
  const quote = calculateQuotation({ estimatedStockValue: '', rate: 1.2, minimumAuditFee: 25000, gstRate: 18 });
  assert.equal(quote.hasEstimatedStockValue, false);
  assert.equal(quote.total, null);
  assert.equal(quote.auditFee, null);
  assert.equal(quote.rate, 1.2);
});

test('default rate slabs include the ₹20 lakh boundary and the higher-value rate', () => {
  assert.equal(calculateQuotation({ estimatedStockValue: 2000000 }).rate, 1.5);
  assert.equal(calculateQuotation({ estimatedStockValue: 2000000.01 }).rate, 1.2);
});
