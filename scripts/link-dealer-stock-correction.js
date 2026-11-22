// Link a correction made before source-part tracking was added to its saved stock.
// Usage: node scripts/link-dealer-stock-correction.js DEALER ORIGINAL_PART CORRECTED_PART
require('dotenv').config();

const { Prisma } = require('@prisma/client');
const DealerStock = require('../models/DealerStock');
const ScanAuditLog = require('../models/ScanAuditLog');
const { getActiveAudit } = require('../utils/audit');
const { normalizePartNumber } = require('../utils/normalize');
const { getPrismaClient, withDatabaseTransaction, disconnectDatabase } = require('../services/prisma');

async function main() {
  const [dealerArg, originalArg, correctedArg] = process.argv.slice(2);
  const dealerCode = String(dealerArg || '').trim().toUpperCase();
  const originalPart = normalizePartNumber(originalArg);
  const correctedPart = normalizePartNumber(correctedArg);
  if (!dealerCode || !originalPart || !correctedPart || originalPart === correctedPart) {
    throw new Error('Provide DEALER ORIGINAL_PART CORRECTED_PART with two different part numbers.');
  }
  const audit = await getActiveAudit({ dealerCode });
  const auditId = String(audit?.auditId || '').trim();
  if (!auditId) throw new Error(`No active audit found for dealer ${dealerCode}.`);
  const result = await withDatabaseTransaction(async () => {
    await getPrismaClient().$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`dealer-stock:${dealerCode}:${auditId}`})) IS NULL AS locked`);
    const stock = await DealerStock.findOne({ dealerCode, auditId, normalizedPartNumber: correctedPart }).lean();
    if (!stock) throw new Error(`Saved stock ${correctedPart} was not found for ${dealerCode} / ${auditId}; no link was made.`);
    const correctedRows = await DealerStock.find({ dealerCode, auditId, sourcePartNumbers: { $exists: true } })
      .select('partNumber sourcePartNumbers').lean();
    const previous = correctedRows.find(row => (row.sourcePartNumbers || []).includes(originalPart));
    if (previous && previous.partNumber !== correctedPart) {
      throw new Error(`Original part ${originalPart} is already linked to ${previous.partNumber}; no link was changed.`);
    }
    if ((stock.sourcePartNumbers || []).includes(originalPart)) return { auditId, linked: false };
    const sourcePartNumbers = [...new Set([...(stock.sourcePartNumbers || []), originalPart])];
    await DealerStock.updateOne({ _id: stock._id }, { $set: { sourcePartNumbers } });
    await ScanAuditLog.create({ action: 'UPDATE', scanId: String(stock._id), dealerCode,
      reason: `Link original dealer-stock part ${originalPart} to corrected part ${correctedPart} for audit ${auditId}`,
      oldData: { sourcePartNumbers: stock.sourcePartNumbers || [] },
      newData: { sourcePartNumbers, partNumber: correctedPart, auditId }, timestamp: new Date() });
    return { auditId, linked: true };
  });
  process.stdout.write(`${result.linked ? 'Linked' : 'Already linked'} ${originalPart} -> ${correctedPart} for ${dealerCode} / ${result.auditId}.\n`);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; })
  .finally(() => disconnectDatabase());
