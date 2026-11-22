// Read-only inspection. Never creates, changes, merges, or deletes database rows.
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: process.env.DAKSH_CONFIG_PATH || path.join(process.env.ProgramData || 'C:\\ProgramData', 'DAKSH', 'config', 'daksh.env'), quiet: true });
require('dotenv').config({ quiet: true });
const { getPrismaClient, disconnectDatabase } = require('../services/prisma');
const normalize = value => String(value ?? '').trim().toUpperCase();
const key = (dealer, bin) => `${normalize(dealer)}::${normalize(bin)}`;

async function main() {
  const prisma = getPrismaClient();
  const report = await prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    const database = await tx.$queryRawUnsafe('SELECT current_database() AS database, current_setting(\'transaction_read_only\') AS "readOnly"');
    const columns = await tx.$queryRawUnsafe("SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name, ordinal_position");
    const tables = [...new Set(columns.filter(c => c.column_name === 'data').map(c => c.table_name))];
    const bins = await tx.$queryRawUnsafe('SELECT * FROM bins ORDER BY "dealerCode", data->>\'binCode\', id');
    const indexes = await tx.$queryRawUnsafe("SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname='public' AND (tablename='bins' OR indexdef ILIKE '%bin%') ORDER BY tablename, indexname");
    const constraints = await tx.$queryRawUnsafe("SELECT c.conname, c.convalidated, c.conrelid::regclass::text AS table_name, pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname='public' AND (c.conrelid='bins'::regclass OR c.confrelid='bins'::regclass) ORDER BY c.conname");
    const references = [];
    const counts = {};
    for (const table of tables) {
      if (!/^[a-z_0-9]+$/.test(table)) throw new Error('Unexpected table name');
      const tableColumns = columns.filter(c => c.table_name === table).map(c => c.column_name);
      const dealerExpr = tableColumns.includes('dealerCode') ? `COALESCE(NULLIF(t."dealerCode",''),t.data->>'dealerCode','')` : `COALESCE(t.data->>'dealerCode','')`;
      const auditExpr = tableColumns.includes('auditId') ? `COALESCE(NULLIF(t."auditId",''),t.data->>'auditId','')` : `COALESCE(t.data->>'auditId','')`;
      const [{ count }] = await tx.$queryRawUnsafe(`SELECT count(*)::integer AS count FROM "${table}"`);
      counts[table] = count;
      // Include native fields and JSON fields, but never return unrelated personal data.
      const values = await tx.$queryRawUnsafe(`SELECT t.id, ${dealerExpr} AS "dealerCode", ${auditExpr} AS "auditId", e.key AS field, e.value AS value
        FROM "${table}" t CROSS JOIN LATERAL jsonb_each(to_jsonb(t)-'data' || t.data) e
        WHERE e.key ~* '(^bin$|bin(code|location|loc[123]|id|s)$|^(source|dest|from|to|current|returnedTo|stockDeductedFrom)Bin$)'
          AND e.value NOT IN ('null'::jsonb, '""'::jsonb, '[]'::jsonb, '{}'::jsonb)
        ORDER BY t.id, e.key`);
      for (const ref of values) references.push({ table, ...ref });
    }
    const inventory = await tx.$queryRawUnsafe('SELECT to_jsonb(t)-\'data\' || t.data AS record FROM inventories t');
    const audits = await tx.$queryRawUnsafe('SELECT id, "dealerCode", "auditId", status, data->>\'auditStatus\' AS "auditStatus", data->>\'auditClosedDate\' AS "closedDate", data->>\'isArchived\' AS archived FROM audits');
    return { inspectedAt: new Date().toISOString(), inspectionMode: 'READ ONLY', database: database[0], counts, bins, indexes, constraints, references, inventory, audits };
  }, { timeout: 120000 });
  const byKey = new Map();
  for (const row of report.bins) {
    const code = row.data?.binCode || row.binLocation || row.bin;
    const k = key(row.dealerCode || row.data?.dealerCode, code);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push({ id: row.id, binCode: code, active: row.data?.active !== false });
  }
  report.duplicateGroups = [...byKey].filter(([, rows]) => rows.length > 1).map(([key, rows]) => ({ key, rows }));
  report.invalidBins = report.bins.filter(row => !normalize(row.data?.binCode) || ['NULL','UNDEFINED'].includes(normalize(row.data?.binCode)) || !normalize(row.dealerCode || row.data?.dealerCode));
  const binIdSet = new Set(report.bins.map(row => row.id));
  const grouped = new Map();
  for (const ref of report.references.filter(ref => ref.table !== 'bins')) {
    const values = Array.isArray(ref.value) ? ref.value : [ref.value];
    for (const value of values) {
      if (typeof value !== 'string' || !normalize(value)) continue;
      const k = key(ref.dealerCode, value);
      if (!grouped.has(k)) grouped.set(k, { key: k, dealerCode: ref.dealerCode, binCode: value, registered: byKey.has(k), byTable: {}, referenceIds: [] });
      const item = grouped.get(k);
      item.byTable[ref.table] = (item.byTable[ref.table] || 0) + 1;
      item.referenceIds.push({ table: ref.table, id: ref.id, field: ref.field, auditId: ref.auditId });
      if (/binid$/i.test(ref.field)) item.registered = binIdSet.has(value);
    }
  }
  report.referenceSummary = [...grouped.values()];
  report.unregisteredReferences = report.referenceSummary.filter(ref => !ref.registered);
  const { calculateInventoryLedger } = require('../services/InventoryCalculationService');
  const inventoryByScope = new Map();
  for (const { record } of report.inventory) {
    const scopeKey = `${record.dealerCode}::${record.auditId}`;
    if (!inventoryByScope.has(scopeKey)) inventoryByScope.set(scopeKey, []);
    inventoryByScope.get(scopeKey).push({ ...record, _id: record.id });
  }
  report.stockByAudit = [...inventoryByScope].map(([scopeKey, rows]) => {
    const scope = { dealerCode: rows[0].dealerCode, auditId: rows[0].auditId };
    const ledger = calculateInventoryLedger(rows, { scope });
    return { scopeKey, ...scope, bins: ledger.binBreakdown.filter(row => Number(row.availableQty) !== 0) };
  });
  delete report.inventory;
  const folder = path.resolve('outputs', 'central-bin-management');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'database-audit.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ mode: report.inspectionMode, binCount: report.bins.length, duplicateGroups: report.duplicateGroups.length, invalidBins: report.invalidBins.length, unregisteredReferenceGroups: report.unregisteredReferences.length, counts: report.counts, bins: report.bins.map(row => ({ id: row.id, dealerCode: row.dealerCode, ...row.data })), stockByAudit: report.stockByAudit, binIndexes: report.indexes.filter(i => i.tablename === 'bins'), constraints: report.constraints }, null, 2));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => disconnectDatabase());
