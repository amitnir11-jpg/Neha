const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('services/PermanentDealerCleanupService.js','utf8');
const guard = fs.readFileSync('prisma/migrations/20261226123000_bounded_permanent_dealer_cleanup/migration.sql','utf8');

function serviceHarness() {
  const events = [];
  const records = {};
  const db = {
    $queryRaw: async query => { events.push(['query', query.sql, query.values]); },
    bin: { deleteMany: async args => { events.push(['Bin',args.where.dealerCode]); return { count: 2000 }; } },
    localPartEntry: { deleteMany: async args => { events.push(['LocalPartEntry',args.where.dealerCode]); return { count: 1 }; } },
    excelStockUploadBatch: { deleteMany: async args => { events.push(['ExcelStockUploadBatch',args.where.dealerCode]); return { count: 1 }; } }
  };
  const registry = new Proxy({}, { get: (_, name) => ({ deleteMany: async filter => {
    events.push([name,filter.dealerCode]); return {deletedCount: 1};
  } }) });
  const ctx = { require(name) {
    if (name === './prisma') return { Prisma:{sql:(strings,...values)=>({sql:strings.join('?'),values})},getPrismaClient:()=>db };
    if (name === '../models/registry') return registry;
    if (name === '../models/UserDealerMapping') return {deleteMany: async () => ({deletedCount:0})};
    return {};
  }, module:{exports:{}},console:{info() {},warn() {},error() {}},Date,JSON,Math,Number,Buffer,process };
  vm.createContext(ctx); vm.runInContext(source, ctx);
  return {ctx,events,records};
}

test('all dependent table deletes precede one scope verification and bin delete', async () => {
  const {ctx,events} = serviceHarness(); const progress = [];
  const counts = await ctx.deleteDealerDataRows('QA1234', event=>progress.push(event));
  const models = ctx.module.exports.DEALER_DATA_MODELS;
  assert.equal(models.at(-1),'Bin');
  const bin = events.findIndex(e=>e[0]==='Bin');
  for (const dependency of ['Inventory','Scan','PartBinLocation','MasterPart','LocalPartEntry','BinLabelPrintLog','FailedScan','AuditCountEvent','ExcelStockUploadBatch']) {
    assert.ok(events.findIndex(e=>e[0]===dependency)>=0);
    assert.ok(events.findIndex(e=>e[0]===dependency)<bin);
  }
  assert.equal(events.filter(e=>e[0]==='query' && e[1].includes('daksh_prepare_permanent_bin_cleanup')).length,1);
  assert.equal(events[bin-1][0],'query');
  assert.equal(counts.Bin,2000);
  assert.equal(progress.length,models.length);
  assert.ok(events.filter(e=>e[0]!=='query').every(e=>e[1]==='QA1234'));
});
test('migration retains ordinary guards and requires both transaction markers and locked dealer', () => {
  assert.match(guard,/daksh_prepare_permanent_bin_cleanup/);
  assert.match(guard,/app\.dealer_cleanup_code/);
  assert.match(guard,/app\.dealer_bin_cleanup_verified/);
  assert.match(guard,/"cleanupStatus"='DELETING'/);
  assert.match(guard,/daksh_bin_has_live_stock/);
  assert.match(guard,/daksh_bin_has_pending_refs/);
  assert.match(guard,/daksh_bin_has_history/);
  assert.doesNotMatch(guard,/DISABLE TRIGGER|DROP CONSTRAINT/i);
});
test('cleanup bounds database waits and recovers stale lock only with dealer row lock', () => {
  assert.match(source,/set_config\('lock_timeout', '3s'/);
  assert.match(source,/set_config\('statement_timeout'/);
  assert.match(source,/FOR UPDATE[`\s]*\);\s*await recoverStaleCleanupLock/);
  assert.match(source,/timeout: 90000,\s*attempts: 1/);
});
