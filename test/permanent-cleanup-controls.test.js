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
