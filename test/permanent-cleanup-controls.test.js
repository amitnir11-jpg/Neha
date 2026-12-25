const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('public/ui.js', 'utf8');

test('a dealer with a cleanup lock can still be previewed, but not deleted', () => {
  const start = source.indexOf('  function updatePermanentCleanupActions()');
  const end = source.indexOf('  async function loadPermanentCleanupDealers()', start);
  const controls = {
    '#permanentCleanupDealer': {
      value: 'dealer-id',
      selectedOptions: [{ dataset: { cleanupStatus: 'DELETING' } }]
    },
    '#permanentCleanupPreviewBtn': { disabled: true },
    '#permanentDeleteDataBtn': { disabled: false },
    '#permanentDeleteDealerBtn': { disabled: false }
  };
  const context = {
    permanentCleanupInProgress: false,
    $: id => controls[id]
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  context.updatePermanentCleanupActions();
  assert.equal(controls['#permanentCleanupPreviewBtn'].disabled, false);
  assert.equal(controls['#permanentDeleteDataBtn'].disabled, true);
  assert.equal(controls['#permanentDeleteDealerBtn'].disabled, true);
});

test('full dealer delete from Dealer Data Delete uses the Super Admin cleanup flow', async () => {
  const start = source.indexOf('  async function deleteAllForDealer()');
  const end = source.indexOf('  function resetDealerDelete()', start);
  const calls = [];
  const context = {
    dealerDeleteCriteria: () => ({ dealerCode: '24064', deleteType: 'full-dealer-data' }),
    selectPermanentCleanupDealerByCode: async code => calls.push(['select', code]),
    executePermanentCleanup: async (operation, options) => calls.push(['execute', operation, options]),
    previewDealerDelete: async () => assert.fail('Legacy deletion preview must not be used for a full dealer delete')
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  await context.deleteAllForDealer();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['select', '24064'],
    ['execute', 'DELETE_DEALER', null]
  ]);
});

test('full dealer delete from Local / Server honors the local-only selection', async () => {
  const start = source.indexOf('  async function deleteLocationData()');
  const end = source.indexOf('  function resetLocationDelete()', start);
  const calls = [];
  const context = {
    locationDeleteCriteria: () => ({ dealerCode: '24064', dataType: 'full-dealer-data', dataLocation: 'both' }),
    selectPermanentCleanupDealerByCode: async code => calls.push(['select', code]),
    executePermanentCleanup: async (operation, options) => calls.push(['execute', operation, options]),
    checkLocationDeleteCount: async () => assert.fail('Permanent cleanup uses its complete server impact preview')
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  await context.deleteLocationData();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['select', '24064'],
    ['execute', 'DELETE_DEALER', { clearLocal: true }]
  ]);
});
