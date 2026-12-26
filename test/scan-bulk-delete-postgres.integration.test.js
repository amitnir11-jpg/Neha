const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

// Only the dedicated GitHub Actions PostgreSQL service or explicit local
// isolated database may run these checks. Never run against Railway or a
// customer's database, even if a normal DATABASE_URL is configured.
const explicitUrl = process.env.DELETE_TEST_DATABASE_URL;
const candidate = explicitUrl || (process.env.CI === 'true' ? process.env.DATABASE_URL : '') || '';
let safe = false;
if (candidate) {
  const url = new URL(candidate);
  safe = ['127.0.0.1', 'localhost'].includes(url.hostname)
    && ((url.port === '5432' && url.pathname === '/daksh_ci' && process.env.CI === 'true')
      || (url.port === '55441' && url.pathname === '/daksh_delete_isolated_test'));
}
if (explicitUrl && !safe) throw new Error('DELETE_TEST_DATABASE_URL must target the dedicated isolated test database.');
if (safe) process.env.DATABASE_URL = candidate;

test('PostgreSQL bulk archival, audit mirrors, projection invalidation and strict dealer bin cleanup', {
  skip: !safe && 'Requires the isolated PostgreSQL regression database with migrations deployed.'
}, async () => {
  const { disconnectDatabase, withDatabaseTransaction, Prisma } = require('../services/prisma');
  const { Dealer, Audit, Bin, Inventory } = require('../models/registry');
  const { softDeleteScans } = require('../services/ScanModificationService');
  const code = 'DELETE-QA-' + randomUUID().slice(0, 8).toUpperCase();
  const otherCode = code + '-OTHER';
  const auditId = code + '-AUDIT';
  const rolledBack = new Error('Intentional fixture rollback');
  try {
    await assert.rejects(withDatabaseTransaction(async db => {
      const dealer = await Dealer.create({ dealerCode: code, dealerName: 'Isolated delete regression' });
      await Dealer.create({ dealerCode: otherCode, dealerName: 'Unrelated isolated dealer' });
      await Audit.create({ dealerCode: code, auditId, status: 'ACTIVE' });
      await Bin.create({ dealerCode: code, binCode: 'A1', active: true });
      await Bin.create({ dealerCode: otherCode, binCode: 'A1', active: true });
      const records = Array.from({ length: 500 }, (_, i) => ({
        _id: code + '-ROW-' + i, scanId: code + '-SCAN-' + i, dealerCode: code, auditId,
        partNumber: 'TESTPART' + i, binLocation: 'A1', scanType: 'INWARD', source: 'manual',
        barcodeIdentityKind: 'SKU', status: 'ACCEPTED', scanStatus: 'ACCEPTED', syncStatus: 'synced',
        masterFound: true, qty: 2, quantity: 2, timestamp: new Date(), isDeleted: false
      }));
      await Inventory.createManyStrict(records);
      await db.partBinLocation.create({ data: {
        id: code + '-PROJECTION', dealerCode: code, auditId, partNumber: 'TESTPART0', normalizedPartNumber: 'TESTPART0',
        binLocation: 'A1', quantity: 2
      } });
      const req = { activeDealerId: code, user: { id: 'test-admin', username: 'test-admin', name: 'Test Admin', role: 'super_admin' },
        body: { reason: 'Test archive' } };
      const result = await softDeleteScans({ dealerCode: code, _id: { $in: records.map(row => row._id) } }, req);
      assert.equal(result.deletedCount, 500);
      assert.equal(await db.inventory.count({ where: { dealerCode: code, isDeleted: true } }), 500);
      assert.equal(await db.inventory.count({ where: { dealerCode: code, isDeleted: false } }), 0);
      assert.equal(await db.scanAuditLog.count({ where: { dealerCode: code, action: 'DELETE' } }), 500);
      const archived = await db.inventory.findUnique({ where: { id: records[0]._id } });
      assert.equal(archived.data.isDeleted, true);
      assert.equal(archived.preDeleteStatus, 'ACCEPTED');
      assert.equal(archived.deletedBy, 'test-admin');
      assert.equal(archived.activeInventory, false);
      assert.equal(archived.remainingQty, 0);
      const log = await db.scanAuditLog.findFirst({ where: { dealerCode: code, scanId: records[0].scanId } });
      assert.equal(log.data.oldData.isDeleted, false);
      assert.equal(log.data.newData.isDeleted, true);
      assert.equal(log.reason, 'Test archive');
      assert.equal(await db.partBinLocation.count({ where: { dealerCode: code } }), 0);

      // Emulate only the authorized permanent cleanup transaction, after the
      // history has been explicitly removed. Scope checks and FK are active.
      await db.dealer.update({ where: { id: dealer._id }, data: { cleanupStatus: 'DELETING' } });
      await db.$queryRaw(Prisma.sql`SELECT set_config('app.dealer_cleanup_code', ${code}, true)`);
      // Prove the scope-wide guard rejects any still-existing archive history.
      // A savepoint lets us inspect the rejection without committing or
      // aborting the outer fixture transaction.
      await db.$executeRawUnsafe('SAVEPOINT check_historical_bin_guard');
      await assert.rejects(db.$queryRaw(Prisma.sql`SELECT daksh_prepare_permanent_bin_cleanup(${code})`), /references remain/);
      await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT check_historical_bin_guard');
      await db.inventory.deleteMany({ where: { dealerCode: code } });
      await db.scanAuditLog.deleteMany({ where: { dealerCode: code } });
      await db.audit.deleteMany({ where: { dealerCode: code } });
      await db.$queryRaw(Prisma.sql`SELECT daksh_prepare_permanent_bin_cleanup(${code})`);
      assert.equal((await db.bin.deleteMany({ where: { dealerCode: code } })).count, 1);
      assert.equal(await db.bin.count({ where: { dealerCode: otherCode } }), 1);
      throw rolledBack;
    }, { timeout: 120000, attempts: 1 }), error => error === rolledBack);
  } finally {
    await disconnectDatabase();
  }
});
