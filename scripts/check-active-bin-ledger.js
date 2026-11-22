// Read-only diagnostic for the same active-bin ledger used by desktop, web,
// label printing and API clients. Run with the target installation's
// DATABASE_URL environment variable.
const centralBins = require('../services/CentralBinService');
const assert = require('node:assert/strict');

async function routeResult(router, path, query) {
  const route = router.stack.find(layer => layer.route?.path === path)?.route;
  if (!route) throw new Error(`Missing route ${path}`);
  const res = {
    statusCode: 200, payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
  await route.stack.at(-1).handle({ query }, res);
  if (res.statusCode !== 200) throw new Error(`${path}: ${res.payload?.message || res.statusCode}`);
  return res.payload;
}

async function main() {
  const dealerCode = String(process.argv[2] || '').trim().toUpperCase();
  if (!dealerCode || dealerCode === 'ALL') throw new Error('Specify one dealer code.');
  const { bins, snapshot } = await centralBins.activeLedger(dealerCode);
  const codes = bins.map(bin => bin.binCode);
  const transferRouter = require('../routes/binTransfer');
  const masterRouter = require('../routes/master');
  const binMasterRouter = require('../routes/binMaster');
  const qrRouter = require('../routes/qr');
  const source = await routeResult(transferRouter, '/source-bins', { dealerCode });
  const master = await routeResult(masterRouter, '/bins', { dealerCode });
  const binMaster = await routeResult(binMasterRouter, '/', { dealerCode });
  const qr = await routeResult(qrRouter, '/bins', { dealerCode });
  for (const result of [source, master, binMaster, qr]) {
    assert.deepEqual(result.bins.map(bin => bin.binCode), codes);
  }
  const destinationsBySource = {};
  for (const sourceBin of codes) {
    const result = await routeResult(transferRouter, '/destination-bins', { dealerCode, sourceBins: [sourceBin] });
    destinationsBySource[sourceBin] = result.bins;
    assert.deepEqual(result.bins, codes.filter(bin => bin !== sourceBin));
  }
  const allSources = await routeResult(transferRouter, '/destination-bins', { dealerCode, sourceBins: codes });
  assert.deepEqual(allSources.bins, []);
  console.log(JSON.stringify({
    dealerCode,
    auditId: snapshot?.scope?.auditId || '',
    auditStatus: snapshot?.scope?.auditStatus || '',
    activeBins: codes,
    availableQtyByBin: Object.fromEntries(bins.map(bin => [bin.binCode, bin.availableQty])),
    destinationsBySource,
    allSourcesMessage: allSources.message,
    matchedEndpoints: ['source-bins', 'destination-bins', 'bin-master', 'master/bins', 'qr/bins']
  }, null, 2));
}

main()
  .catch(error => { console.error(error.message); process.exitCode = 1; })
  .finally(() => require('../services/prisma').prisma.$disconnect());
