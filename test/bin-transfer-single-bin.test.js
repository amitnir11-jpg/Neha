const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Isolate the actual route/workspace functions from the full app startup so
// these regressions can also be run without a PostgreSQL server.
const routeCode = fs.readFileSync('routes/binTransfer.js', 'utf8');
const uiCode = fs.readFileSync('public/ui.js', 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function routeFixture() {
  const calls = [];
  const handler = {};
  const masterRows = {
    A2: { binCode: 'A2', active: true },
    NEW: { binCode: 'NEW', active: true, creationSource: 'EXPLICIT_TRANSFER_DESTINATION' },
    OLD: { binCode: 'OLD', active: true },
    CLOSED: { binCode: 'CLOSED', active: false, creationSource: 'EXPLICIT_TRANSFER_DESTINATION' }
  };
  const response = () => ({
    statusCode: 200, payload: null,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.payload = value; return this; }
  });
  const ctx = {
    clean: value => String(value || '').trim(),
    upper: value => String(value || '').trim().toUpperCase(),
    auth: { requireAuth() {}, validateUserDealerAccess: async (user, dealer) => ({ allowed: user?.dealer === dealer }) },
    resolveTransferAuditId: async () => 'AUD1',
    groupedParts: async (dealer, bin, auditId, options) => {
      calls.push({ dealer, bin, auditId, options });
      assert.notEqual(bin, 'ALL');
      return ['A1', 'A2'].includes(bin) ? [{ partNumber: 'P1', currentBin: bin, availableQty: 3, dealerCode: dealer }] : [];
    },
    Bin: {
      findOne: ({ dealerCode, binCode }) => ({ lean: async () => dealerCode === 'D1' ? masterRows[binCode] || null : null }),
      findOneAndUpdate: async () => null
    },
    router: { get: (path, middleware, fn) => { handler[path] = fn; }, post: (path, middleware, fn) => { handler[path] = fn; } },
    transferPartsAtomically: async input => { calls.push({ transfer: input }); return []; },
    publishTransferRefresh() {}
  };
  vm.createContext(ctx);
  const code = routeCode.slice(routeCode.indexOf('function validTransferBinCode('), routeCode.indexOf('async function destinationBinsForDealer('));
  vm.runInContext(code, ctx);
  const transferRoute = routeCode.slice(routeCode.indexOf("router.post('/transfer',"), routeCode.indexOf("router.get('/history',"));
  vm.runInContext(transferRoute, ctx);
  async function search(query, user = { dealer: 'D1' }) {
    const res = response();
    await handler['/search-bin']({ query: { dealerCode: 'D1', ...query }, user }, res);
    return res;
  }
  async function transfer(body) {
    const res = response();
    await handler['/transfer']({ body: { dealerCode: 'D1', auditId: 'AUD1', singleBinTransfer: true, ...body }, user: { dealer: 'D1' } }, res);
    return res;
  }
  return { calls, search, transfer, ctx };
}

test('server searches one exact positive-stock source and returns only its parts', async () => {
  const f = routeFixture();
  const res = await f.search({ role: 'source', binCode: ' a1 ' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.bin.binCode, 'A1');
  assert.deepEqual(plain(res.payload.parts.map(part => part.currentBin)), ['A1']);
  assert.deepEqual(plain(f.calls), [{ dealer: 'D1', bin: 'A1', auditId: 'AUD1', options: { includeMasterFields: true } }]);
  const missing = await f.search({ role: 'source', binCode: 'A' });
  assert.equal(missing.payload.bin, null);
  assert.deepEqual(plain(missing.payload.parts), []);
});

test('server rejects same source, all-bin, multi-bin and unauthorized lookups before stock query', async () => {
  const f = routeFixture();
  for (const query of [
    { role: 'source', binCode: 'ALL' },
    { role: 'source', binCode: 'A1,A2' },
    { role: 'destination', binCode: 'a1', sourceBin: 'A1' },
    { role: 'destination', binCode: 'A2' }
  ]) assert.equal((await f.search(query)).statusCode, 400);
  assert.equal((await f.search({ role: 'source', binCode: 'A1' }, { dealer: 'D2' })).statusCode, 403);
  assert.equal(f.calls.length, 0);
});

test('destination lookup accepts one stocked or explicitly-created active bin, not dummy or inactive bins', async () => {
  const f = routeFixture();
  for (const [bin, expected] of [['A2', true], ['NEW', true], ['OLD', false], ['CLOSED', false]]) {
    const res = await f.search({ role: 'destination', binCode: bin, sourceBin: 'A1' });
    assert.equal(res.statusCode, 200);
    assert.equal(Boolean(res.payload.bin), expected);
    assert.deepEqual(plain(res.payload.parts), []);
  }
  assert.deepEqual(f.calls.map(call => call.bin), ['A2', 'NEW', 'OLD', 'CLOSED']);
});

test('single-bin transfer cannot submit multiple source or destination bins', async () => {
  const f = routeFixture();
  const body = { sourceBin: 'A1', destinationBin: 'A2', selectedParts: [{ partNumber: 'P1', qty: 1, sourceBin: 'A1', destinationBin: 'A2' }] };
  for (const changed of [
    { sourceBin: 'ALL' }, { destinationBin: 'A1' },
    { selectedParts: [{ ...body.selectedParts[0], sourceBin: 'OTHER' }] },
    { selectedParts: [{ ...body.selectedParts[0], destinationBin: 'OTHER' }] }
  ]) assert.equal((await f.transfer({ ...body, ...changed })).statusCode, 400);
  assert.equal(f.calls.length, 0);
  const ok = await f.transfer(body);
  assert.equal(ok.statusCode, 200);
  assert.equal(f.calls[0].transfer.singleBinTransfer, true);
});

test('atomic single-bin transfer validates only the exact destination before writes', async () => {
  const seen = [];
  const ctx = {
    upper: value => String(value || '').trim().toUpperCase(),
    withDatabaseTransaction: async fn => fn(),
    lookupTransferBin: async (dealer, audit, bin, options) => {
      seen.push({ dealer, audit, bin, options });
      return { bin: bin === 'A2' ? { binCode: bin } : null };
    },
    dealerBins: () => assert.fail('must not load all dealer bins'),
    transferPartInTransaction: async item => { seen.push({ moved: item.toBin }); return item; },
    Bin: { findOneAndUpdate: async () => null }
  };
  vm.createContext(ctx);
  vm.runInContext(routeCode.slice(routeCode.indexOf('async function transferPartsAtomically('), routeCode.indexOf('function publishTransferRefresh(')), ctx);
  const transfer = { dealerCode: 'D1', auditId: 'AUD1', singleBinTransfer: true, transfers: [{ fromBin: 'A1', toBin: 'A2', partNumber: 'P1', qty: 1 }] };
  const rows = await ctx.transferPartsAtomically(transfer);
  assert.equal(rows.length, 1);
  assert.deepEqual(plain(seen), [{ dealer: 'D1', audit: 'AUD1', bin: 'A2', options: { destination: true } }, { moved: 'A2' }]);
  await assert.rejects(ctx.transferPartsAtomically({ ...transfer, transfers: [{ ...transfer.transfers[0], toBin: 'OLD' }] }), /not available/);
  assert.equal(seen.filter(item => item.moved).length, 1);
});

function uiFixture() {
  const elements = new Map();
  const nodes = selector => {
    if (!elements.has(selector)) elements.set(selector, { value: '', textContent: '', innerHTML: '', disabled: false });
    return elements.get(selector);
  };
  const aliases = {
    '[name="dealerCode"]': '#binTransferDealer',
    '[name="sourceBin"]': '#binTransferFromBin',
    '[name="destinationBin"]': '#binTransferToBin'
  };
  const rows = [];
  const calls = [];
  const errors = [];
  const responses = new Map();
  const state = { binTransferParts: [], binTransferLoadedParts: [], binTransferExplicitDestinationBin: '' };
  const ctx = {
    state, AbortController, URLSearchParams, setTimeout,
    $: selector => selector === '.bin-transfer-check:checked' ? rows.find(row => row.checked) || null : nodes(aliases[selector] || selector),
    $$: selector => selector === '.bin-transfer-check' ? rows : selector === '.bin-transfer-check:checked' ? rows.filter(row => row.checked) : [],
    cleanDealerCode: value => String(value || '').trim().toUpperCase(),
    escapeHtml: value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    partLink: value => value,
    setText: (id, value) => { nodes('#' + id).textContent = value; },
    toast: message => errors.push(message),
    api: async (url) => {
      const query = new URL(url, 'http://local').searchParams;
      calls.push(Object.fromEntries(query));
      const response = responses.get(query.get('role') + ':' + query.get('binCode'));
      if (!response) throw Error('No matching fixture');
      return response;
    }
  };
  vm.createContext(ctx);
  vm.runInContext(uiCode.slice(uiCode.indexOf('  function activeBinTransferForm()'), uiCode.indexOf('  async function deleteBinTransferStock(')), ctx);
  nodes('#binTransferDealer').value = 'D1';
  function reply(role, bin, parts = []) { responses.set(role + ':' + bin, { bin: { binCode: bin }, parts }); }
  return { ctx, nodes, rows, calls, errors, state, responses, reply };
}
const part = (bin, code = 'P1') => ({ currentBin: bin, partNumber: code, availableQty: 4, dealerCode: 'D1' });

test('workspace opens without a bin-list request; exact source search loads parts automatically', async () => {
  const f = uiFixture();
  await f.ctx.loadBinTransferBins('D1');
  assert.equal(f.calls.length, 0);
  f.reply('source', 'A1', [part('A1'), part('A2')]); // defensive filtering
  f.nodes('#binTransferSourceSearch').value = ' a1 ';
  await f.ctx.searchBinTransferSource();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0], { dealerCode: 'D1', role: 'source', binCode: 'A1' });
  assert.equal(f.nodes('#binTransferFromBin').value, 'A1');
  assert.deepEqual(plain(f.state.binTransferParts), [part('A1')]);
});

test('destination search blocks the source, and stock events preserve both bins and rendered rows', async () => {
  const f = uiFixture();
  await f.ctx.loadBinTransferBins('D1');
  f.reply('source', 'A1', [part('A1')]);
  f.nodes('#binTransferSourceSearch').value = 'A1';
  await f.ctx.searchBinTransferSource();
  f.nodes('#binTransferDestinationSearch').value = 'A1';
  await f.ctx.searchBinTransferDestination();
  assert.equal(f.calls.length, 1);
  f.reply('destination', 'A2');
  f.nodes('#binTransferDestinationSearch').value = 'A2';
  await f.ctx.searchBinTransferDestination();
  assert.equal(f.nodes('#binTransferToBin').value, 'A2');
  const html = f.nodes('#binTransferPartsRows').innerHTML;
  const data = f.state.binTransferParts;
  f.ctx.queueBinTransferStockRefresh();
  await f.ctx.loadBinTransferBins('D1');
  assert.equal(f.calls.length, 2);
  assert.equal(f.nodes('#binTransferFromBin').value, 'A1');
  assert.equal(f.nodes('#binTransferToBin').value, 'A2');
  assert.equal(f.nodes('#binTransferPartsRows').innerHTML, html);
  assert.equal(f.state.binTransferParts, data);
  assert.match(f.nodes('#binTransferStockStatus').textContent, /Use Refresh/);
});

test('older search responses and changed dealers cannot overwrite the current workspace', async () => {
  const f = uiFixture();
  await f.ctx.loadBinTransferBins('D1');
  let resolveOld;
  f.responses.set('source:A1', new Promise(resolve => { resolveOld = resolve; }));
  f.nodes('#binTransferSourceSearch').value = 'A1';
  const old = f.ctx.searchBinTransferSource();
  f.reply('source', 'A2', [part('A2')]);
  f.nodes('#binTransferSourceSearch').value = 'A2';
  await f.ctx.searchBinTransferSource();
  resolveOld({ bin: { binCode: 'A1' }, parts: [part('A1')] });
  await old;
  assert.equal(f.nodes('#binTransferFromBin').value, 'A2');
  assert.deepEqual(plain(f.state.binTransferParts), [part('A2')]);
  f.nodes('#binTransferDealer').value = 'D2';
  assert.equal(f.ctx.binTransferCriteria().fromBin, '');
  await f.ctx.loadBinTransferBins('D2');
  assert.equal(f.nodes('#binTransferFromBin').value, '');
  assert.deepEqual(plain(f.state.binTransferParts), []);
});

test('a search failure leaves the previously confirmed source and parts intact', async () => {
  const f = uiFixture();
  await f.ctx.loadBinTransferBins('D1');
  f.reply('source', 'A1', [part('A1')]);
  f.nodes('#binTransferSourceSearch').value = 'A1';
  await f.ctx.searchBinTransferSource();
  f.responses.set('source:MISSING', { bin: null, parts: [], message: 'Not found' });
  f.nodes('#binTransferSourceSearch').value = 'MISSING';
  await f.ctx.searchBinTransferSource();
  assert.equal(f.nodes('#binTransferFromBin').value, 'A1');
  assert.deepEqual(plain(f.state.binTransferParts), [part('A1')]);
  assert.equal(f.nodes('#binTransferSourceSearchBtn').disabled, false);
});
