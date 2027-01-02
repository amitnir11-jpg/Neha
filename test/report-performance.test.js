const assert = require('node:assert/strict');
const { test } = require('node:test');
const reports = require('../routes/report');
const Inventory = require('../models/Inventory');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function cachedReportHarness(fixtureRows) {
  const fixture = { rows: fixtureRows || [{
    partNum: 'PART1', productCategory: 'Parts', systemQty: 4,
    physicalQty: 2, totalDealerStockQty: 2, dlc: 10,
    physicalValueOnDlc: 20, systemValueOnDlc: 40, varianceOnDlc: -20,
    scanTypeAction: 'INWARD'
  }], summary: {}, selectedDealer: null, selectedAudit: null };
  const scans = [{ partNumber: 'PART1', qty: 2, scanType: 'INWARD', dealerCode: 'D01', auditId: 'AUD1', masterFound: true }];
  const rawData = { scans, rawLogRows: [{ partNumber: 'PART1', rawScan: 'UPI1/PART1', qty: 2 }], summary: [{}] };
  const cacheModule = require('../utils/reportCache');
  const reportFile = path.resolve('routes/report.js');
  const localRequire = createRequire(reportFile);
  const metadata = { namespace: 'stock-summary', cacheStatus: 'Fresh generated', scope: { dealerCode: 'D01' } };
  const context = { module: { exports: {} }, __dirname: path.dirname(reportFile), Buffer, process, console,
    require: name => name === '../utils/reportCache' ? {
      ...cacheModule,
      getCachedReport: async (namespace, query, builder) => {
        if (namespace === 'partwise-inventory-audit') return { data: fixture };
        if (namespace === 'report-data') return { data: rawData };
        return { data: await builder(query, metadata) };
      }
    } : localRequire(name) };
  vm.runInNewContext(fs.readFileSync(reportFile, 'utf8'), context, { filename: reportFile });
  return { reports: context.module.exports, fixture, rawData };
}

test('Part Inventory Audit modification attachment matches legacy results using scan ID indexing', () => {
  const groups = [
    { scans: [{ uniqueScanId: 'S1' }, { uniqueScanId: 'S1' }, { _id: 'S2' }], lastScanTime: '2026-01-01T00:00:00Z' },
    { scans: [{ scanId: 'S1' }], lastScanTime: '2026-01-02T00:00:00Z' },
    { scans: [{}], lastScanTime: null }
  ];
  const changes = [
    { scanId: 'S2', timestamp: '2026-01-03T00:00:00Z', action: 'EDIT' },
    { scanId: 'S1', timestamp: '2026-01-04T00:00:00Z', action: 'UPDATE' },
    { timestamp: '2026-01-05T00:00:00Z', action: 'QUANTITY_UPDATE' }
  ];
  const legacy = groups.map((group) => {
    const ids = new Set(group.scans.map(scan => String(scan.uniqueScanId || scan.scanId || scan._id || '')));
    const modifications = changes.filter(change => ids.has(String(change.scanId || '')));
    let lastScanTime = group.lastScanTime;
    modifications.forEach(change => {
      if (new Date(change.timestamp) > new Date(lastScanTime || 0)) lastScanTime = change.timestamp;
    });
    return { modifications, lastScanTime };
  });
  const actual = groups.map(group => ({ ...group, scans: group.scans.map(scan => ({ ...scan })) }));
  reports.attachReportModifications(actual, changes);
  assert.deepEqual(actual.map(({ modifications, lastScanTime }) => ({ modifications, lastScanTime })), legacy);
});

test('cached stock and category builders do not treat cache metadata as report rows', async () => {
  const { reports } = cachedReportHarness();
  const query = { dealerCode: 'D01', auditId: 'AUD1' };
  const stock = await reports.buildStockSummaryReport(query);
  assert.equal(stock.detailRows.length, 1);
  const category = await reports.buildCategoryWiseVarianceSummary(query);
  assert.equal(category.grandTotal.sumPhysicalValueOnDLC, 20);
  const reconciliation = await reports.validateValuationReports(query);
  assert.equal(reconciliation.totals.partwise, 20);
});

test('category variance report keeps shortage and excess separate and calculates category totals', async () => {
  const { reports } = cachedReportHarness([
    {
      partNum: 'SHORT1', partNumber: 'SHORT1', productCategory: 'Parts', systemQty: 4,
      physicalQty: 2, totalDealerStockQty: 2, differenceQty: -2, varianceQty: 2,
      dlc: 10, mrp: 20, physicalValueOnDlc: 20, systemValueOnDlc: 40,
      varianceOnDlc: -20, status: 'Short'
    },
    {
      partNum: 'EXCESS1', partNumber: 'EXCESS1', productCategory: 'Parts', systemQty: 0,
      physicalQty: 3, totalDealerStockQty: 3, differenceQty: 3, varianceQty: 3,
      dlc: 4, mrp: 8, physicalValueOnDlc: 12, systemValueOnDlc: 0,
      varianceOnDlc: 12, status: 'Excess'
    }
  ]);
  const category = await reports.buildCategoryWiseVarianceSummary({ dealerCode: 'D01', auditId: 'AUD1' });
  const short = category.rows.find(row => row.action === 'Short');
  const excess = category.rows.find(row => row.action === 'Excess');
  const subtotal = category.rows.find(row => row.rowType === 'subtotal');
  assert.equal(short.sumVarianceOnDLC, -20);
  assert.equal(excess.sumVarianceOnDLC, 12);
  assert.equal(subtotal.productCategory, 'HHML Parts TOTAL');
  assert.equal(subtotal.sumPhysicalValueOnDLC, 32);
  assert.equal(subtotal.sumDmsValueOnDLC, 40);
  assert.equal(subtotal.sumVarianceOnDLC, -8);
  assert.equal(category.grandTotal.sumVarianceOnDLC, -8);
});

test('Raw UPI report loads rows and exports Excel through cached reconciliation', async () => {
  const harness = cachedReportHarness();
  const reportFile = path.resolve('routes/reports.js');
  const localRequire = createRequire(reportFile);
  const context = { module: { exports: {} }, __dirname: path.dirname(reportFile), Buffer, process, console,
    require: name => name === './report' ? harness.reports : localRequire(name) };
  vm.runInNewContext(fs.readFileSync(reportFile, 'utf8'), context, { filename: reportFile });
  let body;
  const headers = {};
  const response = { json: value => { body = value; }, send: value => { body = value; },
    setHeader: (key, value) => { headers[key] = value; },
    status: code => { assert.fail(`Raw UPI returned HTTP ${code}`); } };
  const req = { query: { dealerCode: 'D01', auditId: 'AUD1' }, path: '/raw-upi' };
  await context.module.exports.handleReport(req, response, 'raw-upi', 'Raw UPI Report');
  assert.equal(body.success, true);
  assert.equal(body.rows[0].partNumber, 'PART1');
  assert.equal(body.rows[0].rawScan, 'UPI1/PART1');
  assert.equal(body.pagination.totalRows, 1);
  req.query.format = 'excel';
  await context.module.exports.handleReport(req, response, 'raw-upi', 'Raw UPI Report');
  assert.equal(headers['Content-Type'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.ok(Buffer.isBuffer(body));
  const workbook = new (require('exceljs').Workbook)();
  await workbook.xlsx.load(body);
  assert.equal(workbook.worksheets[0].getRow(4).getCell(2).value, 'UPI1/PART1');
});

test('Scan Register skips valuation reconciliation on first load', async () => {
  const harness = cachedReportHarness();
  const previousBuilder = harness.reports.buildReportData;
  const previousValidation = harness.reports.validateValuationReports;
  const DuplicateScanLog = require('../models/DuplicateScanLog');
  const previousFind = DuplicateScanLog.find;
  const reportFile = path.resolve('routes/reports.js');
  const localRequire = createRequire(reportFile);
  const context = { module: { exports: {} }, __dirname: path.dirname(reportFile), Buffer, process, console,
    require: name => name === './report' ? harness.reports : localRequire(name) };
  try {
    harness.reports.buildReportData = async () => ({ scans: [{
      timestamp: new Date('2026-12-16T07:00:00Z'), scanType: 'INWARD', partNumber: 'PART1',
      dealerCode: 'D01', quantity: 1, syncStatus: 'synced', scanStatus: 'ACCEPTED'
    }] });
    harness.reports.validateValuationReports = async () => { throw new Error('Scan Register must skip valuation reconciliation'); };
    DuplicateScanLog.find = () => ({ sort: () => ({ lean: async () => [] }) });
    vm.runInNewContext(fs.readFileSync(reportFile, 'utf8'), context, { filename: reportFile });
    let body;
    const response = { json: value => { body = value; }, send: value => { body = value; },
      setHeader: () => {}, status: code => { throw new Error(`Unexpected HTTP ${code}`); } };
    await context.module.exports.handleReport({ query: { dealerCode: 'D01' }, path: '/scan-register' }, response, 'scan-register', 'Scan Register');
    assert.equal(body.success, true);
    assert.equal(body.rows.length, 1);
    assert.equal(body.reconciliation, null);
  } finally {
    harness.reports.buildReportData = previousBuilder;
    harness.reports.validateValuationReports = previousValidation;
    DuplicateScanLog.find = previousFind;
  }
});

test('full-master reconciliation reuses supplied inventory even on refresh', async () => {
  const original = Inventory.find;
  Inventory.find = () => { throw new Error('Inventory must not be loaded again'); };
  try {
    const result = await reports.validateValuationReports({
      dealerCode: 'D01', auditId: 'AUD-1', showFullMasterWithZeroScan: 'on', refresh: 'true'
    }, { partwise: { rows: [], summary: {}, selectedDealer: null, selectedAudit: null } });
    assert.equal(result.passed, true);
    assert.equal(result.totals.partwise, 0);
  } finally {
    Inventory.find = original;
  }
});
