const Inventory = require('../models/Inventory');
const { resolveCurrentAudit, calculateInventoryLedger } = require('./InventoryCalculationService');
const { getPrismaClient } = require('./prisma');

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
  // Use the same accepted transaction scope and movement calculation as the
  // Bin Transfer / bin-wise stock workflow, never raw history or master stock.
  const partNumber = String(dependencies.partNumber || '').trim().toUpperCase();
  const query = { dealerCode: scope.dealerCode, auditId: scope.auditId };
  if (partNumber) query.$or = [
    { normalizedPartNumber: partNumber }, { partNumber }, { part: partNumber },
    { normalizedPartNumber: partNumber.toLowerCase() }, { partNumber: partNumber.toLowerCase() }
  ];
  const loadRows = dependencies.loadRows || (async filter => Inventory.find(
    require('../routes/inventory').applyTransactionScanFilter(filter)
  ).sort({ timestamp: -1, createdAt: -1 }).lean());
  const rows = await loadRows(query);
  // This is the shared bin ledger.  A bin is active only when this combined
  // transactional stock view has a positive balance.  Local/manual parts
  // live in PostgreSQL, so they must be included here as well as in the
  // transfer workflow; otherwise clients would receive different bin lists.
  const parts = availablePartsFromLedger(calculateInventoryLedger(rows, { scope }));
  const loadLocalParts = dependencies.loadLocalParts || (async where => getPrismaClient().localPartEntry.findMany({
    where,
    select: {
      partNumber: true,
      normalizedPartNumber: true,
      partDescription: true,
      category: true,
      quantity: true,
      binLocation: true
    }
  }));
  const localPartScope = {
    dealerCode: scope.dealerCode,
    referenceAuditId: scope.auditId,
    status: 'ACTIVE',
    deletedAt: null,
    binLocation: { not: '' }
  };
  if (partNumber) localPartScope.OR = [
    { normalizedPartNumber: partNumber }, { partNumber },
    { normalizedPartNumber: partNumber.toLowerCase() }, { partNumber: partNumber.toLowerCase() }
  ];
  const localRows = await loadLocalParts(localPartScope);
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
}

module.exports = { getAvailableQrStock, availablePartsFromLedger };
