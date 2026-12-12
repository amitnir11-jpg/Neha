const Inventory = require('../models/Inventory');
const DealerStock = require('../models/DealerStock');
const MasterCatalogue = require('../models/MasterCatalogue');
const MasterPart = require('../models/MasterPart');
const ScanAuditLog = require('../models/ScanAuditLog');
const Dealer = require('../models/Dealer');
const { getPrismaClient } = require('./prisma');
const { resolveCurrentAudit, calculateInventoryLedger } = require('./InventoryCalculationService');
const { normalizePartNumber } = require('../utils/normalize');
const { stockMovementType, stockUnitQuantity, activeStockTransaction } = require('../utils/stockQuantity');
const { uniqueReportScans } = require('../utils/reportScanIdentity');

const clean = value => String(value ?? '').trim();
const upper = value => clean(value).toUpperCase();
const keyOf = row => normalizePartNumber(row.normalizedPartNumber || row.partNumber || '');
const timeOf = row => row.createdAt ? new Date(row.createdAt) : null;
const acceptedInward = row => activeStockTransaction(row)
  && stockMovementType(row) === 'INWARD'
  && !['DELETED', 'FAILED', 'PENDING', 'REJECTED', 'DUPLICATE'].includes(upper(row.status || row.scanStatus));

function entrySource(row) {
  const value = [row.source, row.entryMode, row.scanMode, row.scanSource].map(upper).filter(Boolean).join(' ');
  if (/EXCEL/.test(value)) return 'Excel';
  if (/BARCODE|CAMERA|SCANNER/.test(value)) return 'Barcode';
  if (/MANUAL/.test(value)) return 'Manual';
  if (clean(row.rawBarcode || row.rawQR || row.rawScanString) && upper(row.barcodeFormat) !== 'MANUAL') return 'Barcode';
  return 'Unknown';
}

function reconciliationUploadComplete(uploadCoverage, auditId, historical = false) {
  const relevant = uploadCoverage.filter(row => historical || clean(row.newData?.auditId) === auditId)
    .sort((left, right) => new Date(right.timestamp || right.createdAt) - new Date(left.timestamp || left.createdAt));
  return !relevant.length || Number(relevant[0].newData?.skippedRows || 0) === 0;
}

function summarizeEntries({ entries, ledger, masterParts, stockParts, hasUpload, decisions, batches, dealerCode, dealerName, auditId, filters = {} }) {
  const stockSet = new Set(stockParts.map(keyOf).filter(Boolean));
  const reconciliationBatches = [...new Set(stockParts.map(item => clean(item.uploadBatchId)).filter(Boolean))].join(', ');
  const masterSet = new Set(masterParts.map(keyOf).filter(Boolean));
  const decisionMap = new Map(decisions.filter(row => clean(row.scanId || row.newData?.auditId) === auditId)
    .sort((a, b) => new Date(a.timestamp || a.createdAt) - new Date(b.timestamp || b.createdAt))
    .map(row => [keyOf(row), row]));
  const batchMap = new Map(batches.map(batch => [batch.batchId, batch]));
  const stockByPart = new Map(calculateInventoryLedger(ledger).parts.map(row => [row.partNumber, row.availableQty]));
  const groups = new Map();
  for (const entry of uniqueReportScans(entries)) {
    if (!acceptedInward(entry)) continue;
    const partNumber = keyOf(entry);
    if (!partNumber || !masterSet.has(partNumber)) continue;
    const date = timeOf(entry);
    if (!date || Number.isNaN(date.getTime())) continue;
    const source = entrySource(entry);
    const transaction = {
      transactionReference: clean(entry.uniqueScanId || entry.scanId || entry._id || entry.id),
      partNumber, dealerCode, auditId: clean(entry.auditId),
      quantity: stockUnitQuantity(entry), binLocation: clean(entry.binLocation || entry.bin),
      entrySource: source, entryDateTime: date.toISOString(),
      userId: clean(entry.userId || entry.createdBy),
      username: clean(entry.username || entry.loginId || entry.createdByUsername),
      uploadBatchId: clean(entry.uploadBatchId),
      uploadFile: batchMap.get(entry.uploadBatchId)?.fileName || '',
    };
    if (!groups.has(partNumber)) groups.set(partNumber, []);
    const contributions = source === 'Excel' && Array.isArray(entry.excelContributions) ? entry.excelContributions : [];
    if (contributions.length > 1) {
      contributions.forEach((contribution, index) => {
        const batch = batchMap.get(contribution.batchId);
        const batchRow = Array.isArray(batch?.rows) ? batch.rows.find(row => Number(row.sourceRow) === Number(contribution.sourceRow)) : null;
        const committedAt = batchRow?.committedAt || (index === 0 ? transaction.entryDateTime : '');
        groups.get(partNumber).push({ ...transaction,
          transactionReference: `${clean(contribution.batchId)}:${clean(contribution.sourceRow)}`,
          quantity: Number(contribution.qty || 0), entryDateTime: committedAt ? new Date(committedAt).toISOString() : '',
          userId: clean(batch?.uploadedBy || transaction.userId), username: clean(batch?.uploadedByName || transaction.username),
          uploadBatchId: clean(contribution.batchId), uploadFile: clean(batch?.fileName) });
      });
    } else groups.get(partNumber).push(transaction);
  }
  const allRows = [];
  const history = new Map();
  for (const [partNumber, transactions] of groups) {
    transactions.sort((a, b) => a.entryDateTime.localeCompare(b.entryDateTime));
    const scoped = transactions.filter(row => row.auditId === auditId);
    if (!scoped.length) continue;
    const reconciled = stockSet.has(partNumber);
    const reconciliationStatus = !hasUpload ? 'Not Yet Checked' : reconciled ? 'Found' : 'Not Found';
    const decision = decisionMap.get(partNumber);
    const verificationStatus = decision && !reconciled ? (decision.action === 'NEW_PART_CONFIRMED' ? 'Confirmed' : 'Rejected') : 'Pending';
    const binLocations = [...new Set(scoped.map(row => row.binLocation).filter(Boolean))];
    const dated = scoped.filter(row => row.entryDateTime);
    const last = dated[dated.length - 1] || scoped[scoped.length - 1];
    const row = {
      partNumber, dealerCode, dealerName, auditId,
      inwardQuantity: scoped.reduce((sum, item) => sum + item.quantity, 0),
      currentStock: Number(stockByPart.get(partNumber) || 0),
      binLocation: binLocations.join(', '), entrySource: [...new Set(scoped.map(item => item.entrySource))].join(', '),
      firstEntryDate: transactions.find(row => row.entryDateTime)?.entryDateTime || '', lastEntryDate: last.entryDateTime,
      userId: last.userId, username: last.username,
      transactionCount: scoped.length, reconciliationBatch: reconciliationBatches,
      uploadBatchId: last.uploadBatchId, uploadFile: last.uploadFile,
      reconciliationStatus, verificationStatus, partMasterStatus: 'Valid',
      verificationReason: clean(decision?.reason), verifiedBy: clean(decision?.performedByUsername),
      historicalIdentification: decision ? clean(decision.action) : '',
      history: 'View History', verificationAction: reconciliationStatus === 'Not Found' ? 'Verify' : ''
    };
    history.set(partNumber, scoped);
    allRows.push(row);
  }
  const from = filters.fromDate ? new Date(`${filters.fromDate}T00:00:00+05:30`) : null;
  const to = filters.toDate ? new Date(`${filters.toDate}T23:59:59.999+05:30`) : null;
  const match = row => {
    if (filters.partNumber && !row.partNumber.includes(upper(filters.partNumber))) return false;
    if (filters.userId && !history.get(row.partNumber).some(entry => [entry.userId, entry.username].some(value => upper(value).includes(upper(filters.userId))))) return false;
    if (filters.entrySource && !history.get(row.partNumber).some(entry => entry.entrySource.toLowerCase() === clean(filters.entrySource).toLowerCase())) return false;
    if (filters.binLocation && !row.binLocation.toUpperCase().includes(upper(filters.binLocation))) return false;
    if (filters.verificationStatus && row.verificationStatus.toLowerCase() !== clean(filters.verificationStatus).toLowerCase()) return false;
    if (from && new Date(row.lastEntryDate) < from) return false;
    if (to && new Date(row.firstEntryDate) > to) return false;
    return true;
  };
  const visible = allRows.filter(row => row.reconciliationStatus !== 'Found' && match(row)).sort((a, b) => b.lastEntryDate.localeCompare(a.lastEntryDate));
  return { rows: visible, history,
    summary: { potentialNewParts: visible.filter(row => row.reconciliationStatus === 'Not Found').length,
      pendingVerification: visible.filter(row => row.reconciliationStatus === 'Not Found' && row.verificationStatus === 'Pending').length,
      totalInwardQuantity: visible.reduce((sum, row) => sum + row.inwardQuantity, 0),
      potentialNewQuantity: visible.filter(row => row.reconciliationStatus === 'Not Found').reduce((sum, row) => sum + row.inwardQuantity, 0),
      notYetChecked: visible.filter(row => row.reconciliationStatus === 'Not Yet Checked').length,
      comparisonScope: filters.comparisonScope === 'historical' ? 'All Historical Uploads' : 'Current Audit' } };
}

async function buildReport(query, user) {
  const dealerCode = upper(query.dealerCode);
  const historical = query.comparisonScope === 'historical' && user?.role === 'super_admin';
  if (query.comparisonScope === 'historical' && !historical) { const error = new Error('Historical comparison is Super Admin only.'); error.statusCode = 403; throw error; }
  const scope = await resolveCurrentAudit(dealerCode, { auditId: user?.role === 'super_admin' ? query.auditId : '', auditMode: 'current' });
  const auditId = scope.auditId;
  if (!auditId || auditId === '__NO_AUDIT_SELECTED__') return { rows: [], history: new Map(), summary: { potentialNewParts: 0, pendingVerification: 0, totalInwardQuantity: 0, potentialNewQuantity: 0, notYetChecked: 0, comparisonScope: historical ? 'All Historical Uploads' : 'Current Audit' }, auditId: '' };
  const [dealer, entries, ledger, stockParts, decisions, uploadCoverage] = await Promise.all([
    Dealer.findOne({ dealerCode }).lean(),
    Inventory.find({ dealerCode, isDeleted: { $ne: true }, scanType: 'INWARD' }).lean(),
    Inventory.find({ dealerCode, auditId, isDeleted: { $ne: true } }).lean(),
    DealerStock.find(historical ? { dealerCode } : { dealerCode, auditId }).lean(),
    ScanAuditLog.find({ dealerCode, action: { $in: ['NEW_PART_CONFIRMED', 'NEW_PART_REJECTED'] } }).lean(),
    ScanAuditLog.find({ dealerCode, action: 'DEALER_STOCK_UPLOAD_SUMMARY' }).lean()
  ]);
  const partNumbers = [...new Set(entries.map(keyOf).filter(Boolean))];
  const [catalogue, masterParts] = await Promise.all([
    MasterCatalogue.find({ $or: [{ normalizedPartNumber: { $in: partNumbers } }, { partNumber: { $in: partNumbers } }] }).lean(),
    MasterPart.find({ $and: [
      { $or: [{ normalizedPartNumber: { $in: partNumbers } }, { partNumber: { $in: partNumbers } }] },
      { $or: [{ dealerCode }, { dealerCode: '' }, { dealerCode: { $exists: false } }] }
    ] }).lean()
  ]);
  const batchIds = [...new Set(entries.flatMap(row => [clean(row.uploadBatchId), ...(Array.isArray(row.excelContributions) ? row.excelContributions.map(item => clean(item.batchId)) : [])]).filter(Boolean))];
  const batches = batchIds.length ? await getPrismaClient().excelStockUploadBatch.findMany({ where: { dealerCode, batchId: { in: batchIds } }, select: { batchId: true, fileName: true, uploadedBy: true, uploadedByName: true, rows: true } }) : [];
  const incompleteUpload = !reconciliationUploadComplete(uploadCoverage, auditId, historical);
  return { ...summarizeEntries({ entries, ledger, masterParts: catalogue.concat(masterParts), stockParts,
    hasUpload: stockParts.length > 0 && !incompleteUpload, decisions, batches, dealerCode, dealerName: clean(dealer?.dealerName || dealer?.name), auditId,
    filters: { ...query, comparisonScope: historical ? 'historical' : 'current', userId: query.userId || query.userName, binLocation: query.binLocation || query.bin, entrySource: query.newPartSource || query.entrySource || query.entryMode } }), auditId };
}

async function firstRecordedReceipt(scan) {
  if (!acceptedInward(scan)) return null;
  const dealerCode = upper(scan.dealerCode);
  const partNumber = keyOf(scan);
  const auditId = clean(scan.auditId);
  if (!dealerCode || !partNumber || !auditId) return null;
  // This is only needed to decide whether the just-saved receipt is the first
  // one. Loading every receipt for the part on every scan made save latency
  // grow with the audit history. Ask the indexed ledger for one other active
  // inward row instead; a single match is enough to prove this is not the
  // first receipt.
  const currentIdentity = clean(scan.uniqueScanId || scan.scanId);
  const otherReceipt = await Inventory.findOne({
    dealerCode,
    scanType: 'INWARD',
    isDeleted: { $ne: true },
    deletedAt: null,
    isDuplicate: { $ne: true },
    isReversed: { $ne: true },
    reversedAt: null,
    status: { $nin: ['REVERSED', 'reversed', 'VOIDED', 'voided', 'DELETED', 'deleted', 'FAILED', 'failed', 'PENDING', 'pending', 'REJECTED', 'rejected', 'DUPLICATE', 'duplicate'] },
    scanStatus: { $nin: ['REVERSED', 'reversed', 'VOIDED', 'voided', 'DELETED', 'deleted', 'FAILED', 'failed', 'PENDING', 'pending', 'REJECTED', 'rejected', 'DUPLICATE', 'duplicate', 'DUPLICATE_BLOCKED', 'duplicate_blocked'] },
    syncStatus: { $nin: ['FAILED', 'failed', 'REJECTED', 'rejected', 'DUPLICATE', 'duplicate', 'DUPLICATE_BLOCKED', 'duplicate_blocked'] },
    isLocalPart: { $ne: true },
    $and: [
      { $or: [{ normalizedPartNumber: partNumber }, { partNumber }] },
      ...(scan._id ? [{ _id: { $ne: scan._id } }] : []),
      ...(currentIdentity ? [{ uniqueScanId: { $ne: currentIdentity } }, { scanId: { $ne: currentIdentity } }] : [])
    ]
  }).select('_id').lean();
  if (otherReceipt) return null;
  const [match, anyUpload] = await Promise.all([
    DealerStock.findOne({ dealerCode, auditId, $or: [{ normalizedPartNumber: partNumber }, { partNumber }] }).select('_id').lean(),
    DealerStock.findOne({ dealerCode, auditId }).select('_id').lean()
  ]);
  return { firstRecorded: true, partNumber, reconciliationStatus: !anyUpload ? 'Not Yet Checked' : match ? 'Found' : 'Not Found' };
}

module.exports = { acceptedInward, entrySource, reconciliationUploadComplete, summarizeEntries, buildReport, firstRecordedReceipt };
