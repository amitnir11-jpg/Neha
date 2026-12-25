const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');

function selectionHarness(selected = [], checkboxes = []) {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const start = source.indexOf('  function syncPartMasterSelectionFromTable()');
  const end = source.indexOf('  function clearPartSearch(', start);
  assert.notEqual(start, -1, 'selection synchronization helper should exist');
  assert.notEqual(end, -1, 'selection synchronization helper should end before search reset');
  const body = { checkboxes };
  const context = {
    state: { partMasterSelected: new Set(selected) },
    $: selector => selector === '#partMasterRows' ? body : null,
    $$: (selector, root) => selector === '.part-row-select' && root === body ? checkboxes : []
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  return context;
}

test('edit and selected-price actions include the visibly checked current-page part', () => {
  const context = selectionHarness([], [
    { dataset: { partNumber: 'K06431198S670S' }, checked: true }
  ]);

  assert.deepEqual(Array.from(context.syncPartMasterSelectionFromTable()), ['K06431198S670S']);
});

test('visible unchecks remove stale current-page selection but preserve other pages', () => {
  const context = selectionHarness(['PAGE1', 'PAGE2'], [
    { dataset: { partNumber: 'PAGE1' }, checked: false },
    { dataset: { partNumber: 'PAGE2' }, checked: true }
  ]);

  assert.deepEqual(Array.from(context.syncPartMasterSelectionFromTable()), ['PAGE2']);
});

test('selection synchronization is used by edit and selected-price workflows', () => {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  assert.match(source, /const selected = syncPartMasterSelectionFromTable\(\);/);
  assert.match(source, /updateFor === 'selected' \? syncPartMasterSelectionFromTable\(\) : null/);
});
