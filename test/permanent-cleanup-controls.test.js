const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');

function cleanupActionsHarness(cleanupStatus) {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const start = source.indexOf('  function updatePermanentCleanupActions()');
  const end = source.indexOf('  async function loadPermanentCleanupDealers()', start);
  assert.notEqual(start, -1, 'cleanup action state helper should exist');
  assert.notEqual(end, -1, 'cleanup list loader should follow the action helper');
  const selectedOption = { dataset: { cleanupStatus } };
  const select = {
    value: 'dealer-id',
    selectedOptions: [selectedOption]
  };
  const buttons = {
    '#permanentCleanupPreviewBtn': { disabled: true },
    '#permanentDeleteDataBtn': { disabled: true },
    '#permanentDeleteDealerBtn': { disabled: true }
  };
  const context = {
    permanentCleanupInProgress: false,
    $: selector => buttons[selector] || (selector === '#permanentCleanupDealer' ? select : null)
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  context.updatePermanentCleanupActions();
  return { buttons, context };
}

test('a dealer with a cleanup lock can still be previewed to recover a stale lock', () => {
  const { buttons } = cleanupActionsHarness('DELETING');

  assert.equal(buttons['#permanentCleanupPreviewBtn'].disabled, false);
  assert.equal(buttons['#permanentDeleteDataBtn'].disabled, true);
  assert.equal(buttons['#permanentDeleteDealerBtn'].disabled, true);
});

test('restored selected dealer re-enables cleanup actions without requiring another change event', () => {
  const { buttons } = cleanupActionsHarness('');

  assert.equal(buttons['#permanentCleanupPreviewBtn'].disabled, false);
  assert.equal(buttons['#permanentDeleteDataBtn'].disabled, false);
  assert.equal(buttons['#permanentDeleteDealerBtn'].disabled, false);
});

test('Full Dealer Data from Dealer Delete Manager uses permanent Super Admin cleanup', async () => {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const start = source.indexOf('  async function deleteAllForDealer()');
  const end = source.indexOf('  function resetDealerDelete()', start);
  const calls = [];
  const context = {
    dealerDeleteCriteria: () => ({ dealerCode: '24064', deleteType: 'full-dealer-data' }),
    selectPermanentCleanupDealerByCode: async code => calls.push(['select', code]),
    executePermanentCleanup: async operation => calls.push(['execute', operation]),
    previewDealerDelete: async () => assert.fail('Full dealer deletion must not use the legacy route')
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  await context.deleteAllForDealer();
  assert.deepEqual(calls, [
    ['select', '24064'],
    ['execute', 'DELETE_DEALER']
  ]);
});

test('full dealer delete from server-only location leaves local pending data untouched', async () => {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const start = source.indexOf('  async function deleteLocationData()');
  const end = source.indexOf('  function resetLocationDelete()', start);
  const calls = [];
  const context = {
    locationDeleteCriteria: () => ({ dealerCode: '24064', dataType: 'full-dealer-data', dataLocation: 'server' }),
    selectPermanentCleanupDealerByCode: async code => calls.push(['select', code]),
    executePermanentCleanup: async (operation, options) => calls.push(['execute', operation, options]),
    checkLocationDeleteCount: async () => assert.fail('Permanent cleanup performs its complete impact preview')
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  await context.deleteLocationData();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['select', '24064'],
    ['execute', 'DELETE_DEALER', { clearLocal: false }]
  ]);
});
