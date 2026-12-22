const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');

function scannerHarness(options = {}) {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const timers = new Map();
  const nodes = new Map();
  const saves = [];
  const submissions = [];
  let clock = 10000;
  let timerId = 0;
  const node = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, {
      value: '', listeners: {}, focus() { this.focused = true; },
      addEventListener(name, callback) { this.listeners[name] = callback; }
    });
    return nodes.get(selector);
  };
  node('[name="type"]').value = 'INWARD';
  node('[name="binLocation"]').value = 'A1';
  node('#barcodeScanForm').elements = {
    type: node('[name="type"]'), binLocation: node('[name="binLocation"]'),
    binOverride: node('#barcodeBinOverride'),
    part: node('[name="part"]'), qty: node('[name="qty"]'),
    regdNo: node('#barcodeScanForm [name="regdNo"]'), jobCardNo: node('#barcodeScanForm [name="jobCardNo"]')
  };
  const context = {
    $: node, $$: () => [], state: { barcodeCaptureQueue: [], barcodeAutoSaving: false, barcodeSaveActiveCount: 0,
      barcodeBinOverrideClaim: null, barcodeBinOverrideRequiresRearm: false, barcodeBinOverrideLookupRequestId: 0,
      validatedBarcodeBinOverride: '', barcodeLastRaw: '', barcodeLastAt: 0 },
    normalizePartText: value => String(value).trim().toUpperCase(),
    clean: value => String(value ?? '').trim(),
    cleanDealerCode: value => String(value ?? '').trim().toUpperCase(),
    parseRawScanText: () => ({}),
    scanBinValidationScopeKey: (dealer, bin, _type, source) => `${dealer}|${bin}|${source}`,
    barcodeBinOverrideKey: (dealer, bin) => `${dealer}|${bin}|barcode-override`,
    normalizeScanPayload: payload => ({ ...payload, syncKey: payload.syncKey || `SYNC-${payload.rawScan}`,
      uniqueScanId: payload.uniqueScanId || payload.syncKey || `SYNC-${payload.rawScan}` }),
    setBarcodeBinOverrideStatus: () => {},
    getSyncQueue: () => [],
    api: async () => ({ existingBins: [] }),
    activeAuditIdForDealer: () => 'AUD1',
    Date: { now: () => clock },
    window: { DakshScanParser: { validateScannerSequence: () => ({ valid: true, requiresIdentityLookup: false }) } },
    setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, at: clock + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    currentDealerCode: () => '11646', activeAuditIdForScope: () => 'AUD1',
    lockBarcodeDuplicateNotice: () => false, setLivePill: () => {}, setStatusPill: () => {},
    playScanTone: () => {}, toast: () => {}, fillBarcodePartFromRaw: () => {}, focusNextBarcodeField: () => {},
    acceptBarcodeBinQr: () => false,
    formObject: () => ({ dealerCode: '11646', binLocation: node('[name="binLocation"]').value,
      type: node('[name="type"]').value, rawScan: node('#barcodeRaw').value, partNumber: node('[name="part"]').value }),
    submitScan: async (_form, saveOptions) => {
      saves.push(saveOptions.expectedRaw);
      submissions.push(saveOptions.payload);
      if (options.waitForSave) await options.waitForSave(saveOptions.expectedRaw);
      return { success: true, status: 'synced', scan: { ...saveOptions.payload } };
    }
  };
  vm.createContext(context);
  const start = source.indexOf('  function completeBarcodeBinOverride(');
  const end = source.indexOf('  function labelEndpoint(', start);
  vm.runInContext(source.slice(start, end), context);
  const handlersStart = source.indexOf("    $('#barcodeScanForm').addEventListener('submit'");
  const handlersEnd = source.indexOf("    $$('#manualScanForm", handlersStart);
  vm.runInContext(source.slice(handlersStart, handlersEnd), context);
  return {
    context, saves, submissions, node,
    async advance(ms) {
      clock += ms;
      for (const [id, timer] of Array.from(timers)) {
        if (timer.at > clock || !timers.has(id)) continue;
        timers.delete(id);
        await timer.callback();
      }
      await new Promise(resolve => setImmediate(resolve));
    },
    input(value) { node('#barcodeRaw').value = value; node('#barcodeRaw').listeners.input(); }
  };
}

test('scanner without an Enter suffix saves once after the input settles', async () => {
  const h = scannerHarness();
  h.input('35010');
  await h.advance(100);
  h.input('35010ACK00099S');
  await h.advance(199);
  assert.equal(h.saves.length, 0, 'must not submit partial scanner input');
  await h.advance(1);
  assert.deepEqual(h.saves, ['35010ACK00099S']);
  assert.equal(h.context.state.barcodeAutoSaving, false);
});

for (const key of ['Enter', 'Tab']) {
  test(`${key} scanner suffix replaces the idle timer with an immediate save`, async () => {
    const h = scannerHarness();
    h.input('35010ACK00099S');
    let prevented = false;
    h.node('#barcodeRaw').listeners.keydown({ key, shiftKey: false, preventDefault() { prevented = true; } });
    await h.advance(20);
    assert.equal(prevented, true);
    assert.deepEqual(h.saves, ['35010ACK00099S']);
    await h.advance(200);
    assert.equal(h.saves.length, 1);
  });
}

test('Save Web Scan uses the same autosave guard as scanner events', async () => {
  const h = scannerHarness();
  h.input('35010ACK00099S');
  h.node('#barcodeScanForm').listeners.submit({ preventDefault() {} });
  await h.advance(0);
  await h.advance(200);
  assert.deepEqual(h.saves, ['35010ACK00099S']);
});

test('scanner accepts later captures while two bounded saves are in flight', async () => {
  const started = [];
  const releases = new Map();
  const h = scannerHarness({ waitForSave: raw => {
    started.push(raw);
    return new Promise(resolve => releases.set(raw, resolve));
  } });
  h.input('PART111');
  await h.advance(200);
  assert.deepEqual(started, ['PART111']);
  assert.equal(h.node('#barcodeRaw').value, '', 'next physical scan starts with an empty input');
  h.input('PART222');
  await h.advance(200);
  assert.deepEqual(started, ['PART111', 'PART222'], 'a second scan starts before the first save completes');
  h.input('PART333');
  await h.advance(200);
  assert.deepEqual(started, ['PART111', 'PART222'], 'in-flight saves are bounded at two');
  assert.equal(h.context.state.barcodeCaptureQueue.length, 1);
  releases.get('PART111')();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['PART111', 'PART222', 'PART333'], 'a queued scan starts when a slot is released');
  for (const release of releases.values()) release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.context.state.barcodeCaptureQueue.length, 0);
  assert.equal(h.context.state.barcodeSaveActiveCount, 0);
  assert.deepEqual(h.saves, ['PART111', 'PART222', 'PART333']);
});

test('one-time bin override changes only its scan and clears after the saved confirmation', async () => {
  let releaseOverride;
  const h = scannerHarness({ waitForSave: raw => raw === 'PART111'
    ? new Promise(resolve => { releaseOverride = resolve; })
    : Promise.resolve() });
  h.node('#barcodeBinOverride').value = 'A5';
  h.context.state.validatedBarcodeBinOverride = '11646|A5|barcode-override';

  h.input('PART111');
  await h.advance(200);
  assert.equal(h.submissions[0].binLocation, 'A5');
  assert.equal(h.node('[name="binLocation"]').value, 'A1', 'active bin remains unchanged while override saves');
  assert.equal(h.context.state.barcodeBinOverrideClaim.binLocation, 'A5');
  assert.equal(h.node('#barcodeBinOverride').disabled, true);

  h.input('PART222');
  await h.advance(200);
  assert.equal(h.submissions[1].binLocation, 'A1', 'next scan uses the active bin');
  releaseOverride();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.context.state.barcodeBinOverrideClaim, null);
  assert.equal(h.node('#barcodeBinOverride').value, '');
  assert.equal(h.node('[name="binLocation"]').value, 'A1');
});

test('unvalidated one-time bin override blocks the scan without clearing its capture', async () => {
  const h = scannerHarness();
  h.node('#barcodeBinOverride').value = 'A5';
  h.input('PART111');
  await h.advance(200);
  assert.equal(h.saves.length, 0);
  assert.equal(h.context.state.barcodeCaptureQueue.length, 0);
  assert.equal(h.node('#barcodeRaw').value, 'PART111');
  assert.equal(h.node('[name="binLocation"]').value, 'A1');
});

test('failed one-time override stays visible and does not spill to the next part', async () => {
  const h = scannerHarness();
  const claim = { scanId: 'override-1', binLocation: 'A5' };
  h.node('#barcodeBinOverride').value = 'A5';
  h.node('#barcodeBinOverride').disabled = true;
  h.context.state.barcodeBinOverrideClaim = claim;
  h.context.releaseBarcodeBinOverride({ binOverrideClaim: claim });
  assert.equal(h.context.state.barcodeBinOverrideRequiresRearm, true);
  assert.equal(h.node('#barcodeBinOverride').disabled, false);
  assert.equal(h.node('#barcodeBinOverride').value, 'A5');
  h.context.state.validatedBarcodeBinOverride = '11646|A5|barcode-override';
  h.input('PART333');
  await h.advance(200);
  assert.equal(h.saves.length, 0, 'a failed override must be deliberately re-armed before another scan can use it');
  assert.equal(h.node('#barcodeRaw').value, 'PART333');
});

test('audit users do not poll the admin-only devices endpoint', async () => {
  const source = fs.readFileSync('public/ui.js', 'utf8');
  const start = source.indexOf('  function queueDeviceRefresh(');
  const end = source.indexOf('  function refreshScanViewsSoon(', start);
  let scheduled = 0;
  let loads = 0;
  let admin = false;
  let callback;
  const context = { state: {}, document: { hidden: false }, isAdmin: () => admin,
    clearTimeout: () => {}, setTimeout: fn => { scheduled++; callback = fn; },
    loadDevices: async () => { loads++; }, console };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  context.queueDeviceRefresh();
  assert.equal(scheduled, 0);
  admin = true;
  context.queueDeviceRefresh();
  await callback();
  assert.equal(loads, 1);
  context.document.hidden = true;
  await callback();
  assert.equal(loads, 1);
});

test('database readiness rejects a missing bin projection even when inventory exists', async () => {
  const source = fs.readFileSync('server.js', 'utf8');
  const start = source.indexOf('async function verifyApplicationSchema(');
  const end = source.indexOf('async function runPrismaMigrations(', start);
  let rows = [{ table_name: 'users' }, { table_name: 'inventories' }];
  const context = { prisma: { $queryRaw: async () => rows },
    licenseService: { isRequired: () => false }, applicationInitializationState: { schemaVerified: false } };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  await assert.rejects(context.verifyApplicationSchema(), /part_bin_locations/);
  assert.equal(context.applicationInitializationState.schemaVerified, false);
  rows.push({ table_name: 'part_bin_locations' });
  await context.verifyApplicationSchema();
  assert.equal(context.applicationInitializationState.schemaVerified, true);
});

test('repair migration creates the bin table and preserves rows when replayed',
  { skip: !process.env.DATABASE_URL }, async () => {
    const { PrismaClient } = require('@prisma/client');
    const db = new PrismaClient();
    const schema = `barcode_migration_test_${process.pid}_${Date.now()}`;
    const rollback = new Error('Rollback migration test');
    const sql = fs.readFileSync('prisma/migrations/20261004100000_restore_part_bin_locations/migration.sql', 'utf8')
      .replace(/^BEGIN;\s*$/m, '').replace(/^COMMIT;\s*$/m, '');
    const statements = sql.split(';').map(value => value.trim()).filter(Boolean);
    try {
      await assert.rejects(db.$transaction(async tx => {
        await tx.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
        await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${schema}", public`);
        for (const statement of statements) await tx.$executeRawUnsafe(statement);
        await tx.$executeRawUnsafe(`INSERT INTO part_bin_locations
          (id, "dealerCode", "auditId", "partNumber", "normalizedPartNumber", "binLocation", quantity)
          VALUES ('fixture', 'TEST', 'AUD1', 'PART1', 'PART1', 'A1', 9)`);
        for (const statement of statements) await tx.$executeRawUnsafe(statement);
        const rows = await tx.$queryRawUnsafe('SELECT quantity FROM part_bin_locations');
        assert.deepEqual(rows, [{ quantity: 9 }]);
        const indexes = await tx.$queryRawUnsafe(`SELECT indexname FROM pg_indexes WHERE schemaname = '${schema}'`);
        assert.ok(indexes.some(row => row.indexname === 'part_bin_locations_unique_part_bin'));
        throw rollback;
      }, { timeout: 60000 }), error => error === rollback);
    } finally {
      await db.$disconnect();
    }
  });

test('FITTED keeps the captured QR until required vehicle and job card details are entered', async () => {
  const h = scannerHarness();
  h.node('[name="type"]').value = 'FITTED';
  h.node('[name="binLocation"]').value = '';
  h.input('UPI001');
  await h.advance(200);
  assert.equal(h.saves.length, 0);
  assert.equal(h.node('#barcodeRaw').value, 'UPI001');
  const reg = h.node('#barcodeScanForm [name="regdNo"]');
  const job = h.node('#barcodeScanForm [name="jobCardNo"]');
  assert.equal(reg.focused, true);
  reg.value = 'CAR123';
  job.value = 'JC1';
  job.listeners.change();
  await h.advance(35);
  assert.deepEqual(h.saves, ['UPI001']);
});
