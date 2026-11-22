// Explicit non-destructive repair requested by the user: restores stocked bin
// identities and fills foreign-key links. Never archives/deletes bins or scans.
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: process.env.DAKSH_CONFIG_PATH || path.join(process.env.ProgramData || 'C:\\ProgramData','DAKSH','config','daksh.env'), quiet: true });
require('dotenv').config({ quiet: true });
const { withDatabaseTransaction, disconnectDatabase } = require('../services/prisma');
const central = require('../services/CentralBinService');
async function main() {
  const dealer = String(process.argv[2] || '').trim().toUpperCase();
  if (!dealer) throw Error('Usage: node scripts/recover-central-stock-bins.js DEALER');
  const result = await withDatabaseTransaction(async db => {
    const before = await db.$queryRawUnsafe('SELECT id,data FROM inventories ORDER BY id');
    const recovered = await central.recoverStockBins(dealer);
    for (const table of ['inventories','scans','part_bin_locations','audit_count_events']) {
      await db.$executeRawUnsafe(`UPDATE "${table}" t SET "centralBinId"=b.id FROM bins b
        WHERE b."dealerCode"=t."dealerCode" AND upper(btrim(b.data->>'binCode'))=upper(btrim(COALESCE(NULLIF(t.data->>'binLocation',''),NULLIF(t.data->>'bin',''),NULLIF(to_jsonb(t)->>'binLocation',''),to_jsonb(t)->>'bin')))
          AND t."centralBinId" IS DISTINCT FROM b.id`);
      await db.$executeRawUnsafe(`ALTER TABLE "${table}" VALIDATE CONSTRAINT "${table}_central_bin_fk"`);
    }
    const after = await db.$queryRawUnsafe('SELECT id,data FROM inventories ORDER BY id');
    if (JSON.stringify(before) !== JSON.stringify(after)) throw Error('Inventory payload unexpectedly changed');
    return { dealerCode: dealer, restored: recovered.restored, inventoryRowsPreserved: after.length,
      bins: [...recovered.snapshot.bins].map(([binCode,availableQty]) => ({binCode,availableQty})) };
  });
  fs.mkdirSync('outputs/central-bin-management', { recursive: true });
  fs.writeFileSync('outputs/central-bin-management/applied-stock-recovery.json', JSON.stringify(result,null,2));
  console.log(JSON.stringify(result,null,2));
}
main().catch(e => { console.error(e.message); process.exitCode=1; }).finally(disconnectDatabase);
