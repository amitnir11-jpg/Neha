const Inventory = require('../models/Inventory');
const { resolveCurrentAudit, calculateInventoryLedger } = require('./InventoryCalculationService');
const { getPrismaClient } = require('./prisma');
const { getCachedResponse } = require('../utils/safeCache');

function availablePartsFromLedger(ledger) {
  const details = new Map(ledger.parts.map(part => [part.partNumber, part]));
  return ledger.binBreakdown.filter(row => Number(row.availableQty) > 0).map(row => ({
    dealerCode: ledger.scope.dealerCode, auditId: ledger.scope.auditId,
    binLocation: row.binLocation, partNumber: row.partNumber,
    partDescription: details.get(row.partNumber)?.partDescription || '',
    category: details.get(row.partNumber)?.category || '', qty: Number(row.availableQty)
  }));
}

async function getAvailableQrStock(dealerCode, dependencies = {}) {
  const dealer = String(dealerCode || '').trim().toUpperCase();
  if (!dealer || dealer === 'ALL') return { parts: [], bins: new Map() };
  const scope = await (dependencies.resolveCurrentAudit || resolveCurrentAudit)(dealer, { auditMode: 'current' });
  if (!['ACTIVE','IN_PROGRESS'].includes(scope.auditStatus)) return { scope, parts: [], bins: new Map() };
  const buildSnapshot = async () => {
  // Use the same accepted transaction scope and movement calculation as the
  // Bin Transfer / bin-wise stock workflow, never raw history or master stock.
  const loadRows = dependencies.loadRows || (async filter => Inventory.find(
    require('../routes/inventory').applyTransactionScanFilter(filter)
  ).sort({ timestamp: -1, createdAt: -1 }).lean());
  const rows = await loadRows({ dealerCode: scope.dealerCode, auditId: scope.auditId });
  // This is the shared bin ledger.  A bin is active only when this combined
  // transactional stock view has a positive balance.  Local/manual parts
  // live in PostgreSQL, so they must be included here as well as in the
  // transfer workflow; otherwise clients would receive different bin lists.
  const parts = availablePartsFromLedger(calculateInventoryLedger(rows, { scope }));
  const loadLocalParts = dependencies.loadLocalParts || (async where => getPrismaClient().localPartEntry.findMany({ where }));
  const localRows = await loadLocalParts({
    dealerCode: scope.dealerCode,
    referenceAuditId: scope.auditId,
    status: 'ACTIVE',
    deletedAt: null,
    binLocation: { not: '' }
  });
  for (const entry of localRows) {
    const qty = Number(entry.quantity || 0);
    const binLocation = String(entry.binLocation || '').trim().toUpperCase();
    if (!(qty > 0) || !binLocation) continue;
    parts.push({
      dealerCode: scope.dealerCode,
      auditId: scope.auditId,
      binLocation,
      partNumber: entry.partNumber || entry.normalizedPartNumber || '',
      partDescription: entry.partDescription || '',
      category: entry.category || '',
      qty
    });
  }
  const bins = new Map();
  parts.forEach(part => bins.set(part.binLocation, (bins.get(part.binLocation) || 0) + part.qty));
  return { scope, parts, bins };
  };

  // Fixture-backed callers must remain isolated. Production callers share a
  // short lived snapshot across bin pickers and the all-bin parts list; stock
  // writes invalidate these tags and dealer/audit scope versions immediately.
  if (Object.keys(dependencies).length) return buildSnapshot();
  const cached = await getCachedResponse('available-qr-stock', {
    dealerCode: scope.dealerCode,
    auditId: scope.auditId
  }, buildSnapshot, {
    ttlMs: 15_000,
    tags: ['inventory', 'scans', 'bins', 'master', 'catalogue'],
    scope: { dealerCode: scope.dealerCode, auditId: scope.auditId }
  });
  return cached.data;
}

module.exports = { getAvailableQrStock, availablePartsFromLedger };
