const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const User = require('../models/User');
const {
  runDealerCleanup,
  removeDealerFromUsers,
  deleteBinRowsForCleanup,
  recoverStaleCleanupLock,
  DEALER_DATA_MODELS,
  mapWithConcurrency
} = require('../services/PermanentDealerCleanupService');

function harness(confirm) {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const start = source.indexOf('  async function executePermanentCleanup(');
  const end = source.indexOf('  function selectedAdminDeleteIds()', start);
  const select = { value: 'dealer-primary-id', disabled: false };
  const buttons = { '#permanentCleanupDealer': select,
    '#permanentDeleteDataBtn': { textContent: 'Delete All Dealer Data' },
    '#permanentDeleteDealerBtn': { textContent: 'Permanently Delete Dealer & All Data' } };
  const requests = [];
  const prompts = [];
  const messages = [];
  const context = {
    permanentCleanupInProgress: false, permanentCleanupPreviewData: null,
    $: id => { assert.ok(buttons[id], `Unexpected extra form field ${id}`); return buttons[id]; },
    window: { confirm: message => { prompts.push(message); return confirm(select); } },
    updatePermanentCleanupActions() {},
    previewPermanentCleanup: async () => {
      context.permanentCleanupPreviewData = { dealer: { id: select.value, dealerCode: '24064', dealerName: 'SHIVYA' }, previewToken: 'signed-preview' };
    },
    api: async (path, options) => {
      requests.push({ path, ...options });
      return { jobId: 'test-job', deletedCounts: {}, dealerDeleted: options.body.operation === 'DELETE_DEALER' };
    },
    setText: (_id, message) => messages.push(message),
    removeLocalMatching: () => ({ localQueueDeleted: 2, localLogDeleted: 1 }),
    loadPermanentCleanupDealers: async () => {}, loadDealers: async () => {}, refreshAfterDelete: async () => {}
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  return { context, requests, prompts, select, messages };
}

test('permanent dealer deletion asks once and sends only explicit confirmation', async () => {
  const { context, requests, prompts } = harness(() => true);
  await context.executePermanentCleanup('DELETE_DEALER');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /24064.*SHIVYA.*all their data/);
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0].body)), {
    dealerId: 'dealer-primary-id', previewToken: 'signed-preview', operation: 'DELETE_DEALER', confirmed: true
  });
});

test('cancelling the single confirmation sends no deletion', async () => {
  const { context, requests, prompts, select } = harness(() => false);
  await context.executePermanentCleanup('DELETE_DATA');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /account will remain/);
  assert.equal(requests.length, 0);
  assert.equal(select.disabled, false);
});

test('switching the selected dealer during confirmation cannot delete the old target', async () => {
  const { context, requests } = harness(select => { select.value = 'another-dealer'; return true; });
  await assert.rejects(context.executePermanentCleanup('DELETE_DEALER'), /Dealer changed/);
  assert.equal(requests.length, 0);
});

test('double clicking permanent deletion sends one request and one confirmation', async () => {
  const { context, requests, prompts } = harness(() => true);
  await Promise.all([context.executePermanentCleanup('DELETE_DATA'), context.executePermanentCleanup('DELETE_DATA')]);
  assert.equal(prompts.length, 1);
  assert.equal(requests.length, 1);
});

test('a post-commit refresh timeout is reported as committed cleanup, not deletion failure', async () => {
  const { context, requests, messages } = harness(() => true);
  context.loadPermanentCleanupDealers = async () => { throw new Error('Server response delayed — retry.'); };

  await context.executePermanentCleanup('DELETE_DATA');

  assert.equal(requests.length, 1);
  assert.match(messages.at(-1), /Cleanup succeeded/);
  assert.match(messages.at(-1), /cleanup is committed; refresh failed/);
  assert.match(messages.at(-1), /local pending scans/);
});

test('server failure preserves local pending scans when deleting from both locations', async () => {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const start = source.indexOf('  async function deleteLocationData()');
  const end = source.indexOf('  function resetLocationDelete()', start);
  const calls = [];
  const context = {
    locationDeleteCriteria: () => ({ dealerCode: '24064', dataType: 'full-dealer-data', dataLocation: 'both' }),
    selectPermanentCleanupDealerByCode: async code => calls.push(['select', code]),
    executePermanentCleanup: async (_operation, options) => {
      calls.push(['execute', options]);
      throw new Error('Server cleanup failed.');
    }
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  await assert.rejects(context.deleteLocationData(), /Server cleanup failed/);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['select', '24064'],
    ['execute', { clearLocal: true }]
  ]);
});

test('full dealer delete from both locations uses the confirmed cleanup flow and includes local data', async () => {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const start = source.indexOf('  async function deleteLocationData()');
  const end = source.indexOf('  function resetLocationDelete()', start);
  const calls = [];
  const context = {
    locationDeleteCriteria: () => ({ dealerCode: '24064', dataType: 'full-dealer-data', dataLocation: 'both' }),
    selectPermanentCleanupDealerByCode: async code => calls.push(['select', code]),
    executePermanentCleanup: async (operation, options) => calls.push(['execute', operation, options])
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  await context.deleteLocationData();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['select', '24064'],
    ['execute', 'DELETE_DEALER', { clearLocal: true }]
  ]);
});

test('permanent cleanup deletes bins through the transaction delegate without invoking audit hooks', async () => {
  const calls = [];
  const deleted = await deleteBinRowsForCleanup('QA20389576', {
    $queryRaw: async query => calls.push(query),
    bin: { deleteMany: async args => { calls.push(args); return { count: 32 }; } }
  });
  assert.equal(deleted, 32);
  assert.match(calls[0].sql, /daksh_prepare_permanent_bin_cleanup/);
  assert.deepEqual(calls[0].values, ['QA20389576']);
  assert.deepEqual(calls[1], { where: { dealerCode: 'QA20389576' } });
});

test('permanent cleanup covers completed-audit counts, scoped catalogue and upload batches', () => {
  assert.ok(DEALER_DATA_MODELS.includes('Audit'));
  assert.ok(DEALER_DATA_MODELS.includes('AuditCountEvent'));
  assert.ok(DEALER_DATA_MODELS.includes('MasterCatalogue'));
  assert.ok(DEALER_DATA_MODELS.includes('ExcelStockUploadBatch'));
});

test('permanent cleanup impact counts bound parallel database reads', async () => {
  let active = 0;
  let maxActive = 0;
  const values = await mapWithConcurrency(Array.from({ length: 20 }, (_, index) => index), 6, async value => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setImmediate(resolve));
    active -= 1;
    return value * 2;
  });

  assert.equal(maxActive, 6);
  assert.deepEqual(values, Array.from({ length: 20 }, (_, index) => index * 2));
});

test('stale cleanup locks are recovered and marked failed without deleting dealer data', async () => {
  const calls = [];
  const now = Date.now();
  const client = {
    dealer: {
      findUnique: async () => ({ id: 'dealer-id', dealerCode: 'QA20389576', cleanupStatus: 'DELETING' }),
      update: async args => { calls.push(['dealer.update', args]); return {}; }
    },
    permanentDealerCleanupAudit: {
      findFirst: async () => ({ jobId: 'job-id', startedAt: new Date(now - 11 * 60 * 1000) }),
      update: async args => { calls.push(['audit.update', args]); return {}; }
    }
  };
  assert.equal(await recoverStaleCleanupLock(client, 'dealer-id', 'QA20389576', now), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][1].data.cleanupStatus, null);
  assert.equal(calls[1][1].data.status, 'FAILED');
  assert.match(calls[1][1].data.errorMessage, /No partial dealer deletion was committed/);
});

test('a recent running cleanup keeps its dealer lock', async () => {
  let unlockCalls = 0;
  const now = Date.now();
  const client = {
    dealer: {
      findUnique: async () => ({ id: 'dealer-id', dealerCode: 'QA20389576', cleanupStatus: 'DELETING' }),
      update: async () => { unlockCalls += 1; }
    },
    permanentDealerCleanupAudit: {
      findFirst: async () => ({ jobId: 'job-id', startedAt: new Date(now - 1000) }),
      update: async () => { unlockCalls += 1; }
    }
  };
  assert.equal(await recoverStaleCleanupLock(client, 'dealer-id', 'QA20389576', now), false);
  assert.equal(unlockCalls, 0);
});

test('deleting a completed dealer from Dealer Master opens permanent cleanup for that dealer', async () => {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const start = source.indexOf('  async function deleteDealerMaster(');
  const end = source.indexOf('  async function startNewAuditForDealer(', start);
  const calls = [];
  const context = {
    state: { user: { role: 'super_admin' } },
    cleanDealerCode: value => String(value || '').trim().toUpperCase(),
    normalizeUiRole: value => String(value || '').trim().toLowerCase(),
    normalizeAuditWorkflowStatus: value => String(value || '').trim().toUpperCase(),
    dealerByCode: () => ({ auditStatus: 'COMPLETED' }),
    window: { confirm: () => true },
    $: selector => selector.includes('adminDeleteMasterTab') ? { classList: { contains: () => false }, click() { calls.push('open-tab'); } } : null,
    selectPermanentCleanupDealerByCode: async code => { calls.push(`select:${code}`); },
    executePermanentCleanup: async operation => { calls.push(`execute:${operation}`); },
    toast: message => calls.push(message),
    loadDealers: async () => assert.fail('Completed dealer must not be deactivated')
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  await context.deleteDealerMaster('QA20389576', 'Isolated QA');
  assert.deepEqual(calls, [
    'open-tab', 'select:QA20389576', 'execute:DELETE_DEALER'
  ]);
});

test('deleting a clean dealer as Super Admin opens permanent cleanup instead of deactivation', async () => {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const start = source.indexOf('  async function deleteDealerMaster(');
  const end = source.indexOf('  async function startNewAuditForDealer(', start);
  const calls = [];
  const context = {
    state: { user: { role: 'super_admin' } },
    cleanDealerCode: value => String(value || '').trim().toUpperCase(),
    normalizeUiRole: value => String(value || '').trim().toLowerCase(),
    normalizeAuditWorkflowStatus: value => String(value || '').trim().toUpperCase(),
    dealerByCode: () => ({ auditStatus: 'NONE' }),
    window: { confirm: () => assert.fail('Permanent cleanup asks for its own explicit confirmation') },
    $: selector => selector.includes('adminDeleteMasterTab') ? { classList: { contains: () => false }, click() { calls.push('open-tab'); } } : null,
    selectPermanentCleanupDealerByCode: async code => { calls.push(`select:${code}`); },
    executePermanentCleanup: async operation => { calls.push(`execute:${operation}`); },
    toast: message => calls.push(message),
    loadDealers: async () => assert.fail('Super Admin delete must not use the deactivate endpoint')
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  await context.deleteDealerMaster('QA20389576', 'Isolated QA');
  assert.deepEqual(calls, [
    'open-tab', 'select:QA20389576', 'execute:DELETE_DEALER'
  ]);
});

test('retirement tombstones block writes but allow scoped cleanup deletes', () => {
  const migration = fs.readFileSync('prisma/migrations/20261226110000_allow_cleanup_of_retired_dealer_rows/migration.sql', 'utf8');
  assert.match(migration, /EXISTS \(SELECT 1 FROM deleteddealers d WHERE d\."targetDealerCode" = row_dealer_code\)\s+AND NOT \(TG_OP = 'DELETE' AND current_setting\('app\.dealer_cleanup_code', true\) = row_dealer_code\)/);
  assert.match(migration, /Dealer % has been permanently deleted; delayed sync is blocked/);
});

test('cleanup transaction grants its dealer scope before removing user access', () => {
  const source = fs.readFileSync('services/PermanentDealerCleanupService.js', 'utf8');
  const grant = source.indexOf("set_config('app.dealer_cleanup_code'");
  const removeAccess = source.indexOf('removeDealerFromUsers(dealerCode)', grant);
  assert.ok(grant >= 0 && removeAccess > grant);

  const migration = fs.readFileSync('prisma/migrations/20261226113000_allow_scoped_user_access_removal/migration.sql', 'utf8');
  assert.match(migration, /TG_OP = 'UPDATE'[\s\S]*current_setting\('app\.dealer_cleanup_code', true\) = locked_code[\s\S]*NOT dealer_cleanup_json_access_has\(row_json, locked_code\)/);
  assert.match(migration, /Dealer % is locked for permanent cleanup; user access is blocked/);
});

test('cleanup guards compare shared user membership deltas and bypass only scoped permanent bin deletes', () => {
  const migration = fs.readFileSync('prisma/migrations/20261226140000_isolate_dealer_cleanup_guards/migration.sql', 'utf8');
  assert.match(migration, /dealer_cleanup_user_has_code\(old_json, candidate\.dealer_code\)/);
  assert.match(migration, /TG_OP = 'INSERT' OR NOT dealer_cleanup_user_has_code/);
  assert.match(migration, /current_setting\('app\.dealer_cleanup_code', true\) = row_dealer_code/);
  assert.match(migration, /current_setting\('app\.dealer_cleanup_code', true\) = upper\(btrim\(OLD\."dealerCode"\)\)/);
  assert.match(migration, /current_setting\('app\.dealer_bin_cleanup_verified', true\) = upper\(btrim\(OLD\."dealerCode"\)\)/);
  assert.match(migration, /d\."cleanupStatus" = 'DELETING'/);
  assert.match(migration, /daksh_bin_has_live_stock\(dealer, code\)/);
  assert.match(migration, /daksh_bin_has_pending_refs\(dealer, code\)/);
  assert.match(migration, /daksh_bin_has_history\(dealer, code\)/);
});

test('dealer cleanup removes user access with one scoped SQL update', async () => {
  let query;
  const updated = await removeDealerFromUsers('1234', {
    $queryRaw: async sql => {
      query = sql;
      return [{ count: 8 }];
    }
  });

  assert.equal(updated, 8);
  assert.match(query.sql, /WITH candidates AS/);
  assert.match(query.sql, /UPDATE users u/);
  assert.match(query.sql, /dealer_cleanup_json_access_has\(to_jsonb\(u\)/);
  assert.match(query.sql, /jsonb_array_elements/);
  assert.ok(query.values.filter(value => value === '1234').length >= 5);
  assert.doesNotMatch(query.sql, /upsert/i);
});

test('backend rejects unconfirmed deletion and rechecks current Super Admin access', async () => {
  const original = User.findOne;
  const input = { dealerId: 'dealer-primary-id', operation: 'DELETE_DEALER', actor: { id: 'user-id', role: 'super_admin' } };
  try {
    User.findOne = () => assert.fail('Unconfirmed cleanup accessed the database');
    for (const confirmed of [undefined, false, 'true']) {
      await assert.rejects(runDealerCleanup({ ...input, confirmed }), error => error.code === 'CLEANUP_CONFIRMATION_REQUIRED');
    }
    await assert.rejects(runDealerCleanup({ ...input, confirmed: true, actor: { id: 'user-id', role: 'admin' } }), error => error.code === 'SUPER_ADMIN_REQUIRED');
    User.findOne = () => ({ lean: async () => ({ role: 'admin', active: true }) });
    await assert.rejects(runDealerCleanup({ ...input, confirmed: true }), error => error.code === 'SUPER_ADMIN_REQUIRED');
  } finally {
    User.findOne = original;
  }
});
