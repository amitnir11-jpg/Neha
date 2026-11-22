const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('dashboard analysis partitions reconciled part lines without posting stock', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');
  const start = source.indexOf('  function dashboardReconciliationCategory(row = {}) {');
  const end = source.indexOf('  function renderDashboardEntrySources(data) {', start);
  assert.ok(start >= 0 && end > start);
  const labels = {};
  const ring = { style: { setProperty() {} }, setAttribute() {} };
  const context = {
    dashboardAnalysisCategories: null,
    renderDashboardAnalysis() {},
    $: (selector) => selector === '#dashboardCompletionRing' ? ring : null,
    setText: (id, value) => { labels[id] = value; },
    setDashboardKpiValue: (id, value) => { labels[id] = value; },
    wholeNumber: (value) => String(value)
  };
  vm.createContext(context);
  vm.runInContext(`${source.slice(start, end)}\nthis.render = renderDashboardReconciliation;`, context);
  context.render({
    summary: { totalPartsUploaded: 4 },
    rows: [
      { dmsStock: 5, actualStock: 5, dlc: 10, actualStockValue: 50 },
      { dmsStock: 5, actualStock: 3, dlc: 10, shortageValue: 20 },
      { dmsStock: 2, actualStock: 4, dlc: 10, excessValue: 20 },
      { dmsStock: 6, actualStock: 0, dlc: 10, shortageValue: 60 }
    ]
  });
  assert.deepEqual(JSON.parse(JSON.stringify(context.dashboardAnalysisCategories.map((item) => [item.key, item.parts, item.qty, item.value]))), [
    ['matched', 1, 5, 50], ['shortage', 1, 2, 20], ['excess', 1, 2, 20], ['pending', 1, 6, 60]
  ]);
  assert.equal(labels.dashOpenExceptions, '2');
  assert.equal(labels.dashboardCompletionPercent, '75%');
  context.render({ summary: { totalPartsUploaded: 0 }, rows: [] });
  assert.equal(context.dashboardAnalysisCategories, null);
  assert.equal(labels.dashOpenExceptions, '—');
  assert.equal(context.dashboardReconciliationCategory({ dmsStock: 2, actualStock: 0 }), 'pending');
  assert.equal(context.dashboardReconciliationCategory({ dmsStock: 2, actualStock: 1 }), 'shortage');
  assert.equal(context.dashboardReconciliationCategory({ dmsStock: 2, actualStock: 3 }), 'excess');
});
