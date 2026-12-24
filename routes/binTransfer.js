const express = require('express');
const { randomUUID } = require('crypto');
const ExcelJS = require('exceljs');
const QRCode = require('qrcode');
const Inventory = require('../models/Inventory');
const Bin = require('../models/Bin');
const centralBins = require('../services/CentralBinService');
const MasterPart = require('../models/MasterPart');
const MasterCatalogue = require('../models/MasterCatalogue');
const BinTransferHistory = require('../models/BinTransferHistory');
const BinLabelPrintLog = require('../models/BinLabelPrintLog');
const auth = require('./auth');
const { formatIstDateTime } = require('../utils/time');
const { calculateInventoryLedger, resolveCurrentAudit } = require('../services/InventoryCalculationService');
const { applyTransactionScanFilter } = require('./inventory');
const { stockMovementType, stockMovementBin, activeStockTransaction } = require('../utils/stockQuantity');
const { withDatabaseTransaction, Prisma, getPrismaClient } = require('../services/prisma');
const scanModification = require('../services/ScanModificationService');
const { invalidateCache } = require('../utils/safeCache');
const { firstNonBlankValue } = require('../utils/binTransfer');
const { normalizePartNumber } = require('../utils/normalize');

const router = express.Router();

// Personal print preferences only: never creates bins or posts inventory.
async function labelPreferenceAccess(req) {
  const dealerCode = String(req.query.dealerCode || req.body.dealerCode || '').trim().toUpperCase();
  const access = await auth.validateUserDealerAccess(req.user, dealerCode);
  if (!access.allowed) throw Object.assign(new Error('Unauthorized dealer access.'), { status: 403 });
  return { dealerCode, userId: String(req.user.id || req.user._id || '') };
}
router.get('/labels/preferences', auth.requireAuth, async (req, res) => {
  try {
    const scope = await labelPreferenceAccess(req);
    const preferences = await require('../services/BinLabelPreferenceService').read(scope.userId, scope.dealerCode);
    return res.json({ success: true, preferences });
  } catch (error) { return res.status(error.status || 500).json({ success: false, message: error.message }); }
});
router.put('/labels/preferences', auth.requireAuth, async (req, res) => {
  try {
    const scope = await labelPreferenceAccess(req);
    const result = await require('../services/BinLabelPreferenceService').save(scope.userId, scope.dealerCode, req.body);
    return res.json({ success: true, ...result });
  } catch (error) { return res.status(error.status || 500).json({ success: false, message: error.message }); }
});

function clean(value) {
  return String(value || '').trim();
}

function upper(value) {
  return clean(value).toUpperCase();
}

function normalizePart(value) {
  return upper(value).replace(/\s+/g, '');
}

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function binRegex(bin) {
  return new RegExp(`^${escapeRegExp(clean(bin))}$`, 'i');
}

const PART_NUMBER_FIELDS = ['normalizedPartNumber', 'partNumber', 'part', 'partNo', 'extractedPartNumber'];

function compactBins(items = []) {
  const seen = new Set();
  return items
    .map((item) => {
      const binCode = clean(typeof item === 'string' ? item : item.binCode || item.binLocation || item.bin || item._id);
      if (!binCode || ['NULL', 'UNDEFINED'].includes(binCode.toUpperCase())) return null;
      const key = binCode.toUpperCase();
      if (seen.has(key)) return null;
      seen.add(key);
      return {
        binCode,
        binName: clean(item.binName || item.label || binCode),
        category: clean(item.category || ''),
        qty: Number(item.qty || 0)
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.binCode.localeCompare(b.binCode, undefined, { numeric: true, sensitivity: 'base' }));
}

function userName(req) {
  return (req.user && (req.user.name || req.user.username || req.user.email)) || 'System';
}

function arrayInput(value) {
  if (Array.isArray(value)) return value;
  return String(value || '')
    .split(/[\n,;]+/)
    .map(clean)
    .filter(Boolean);
}

function numberSetting(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function labelSettings(input = {}) {
  return {
    labelWidthMm: numberSetting(input.labelWidthMm || input.labelWidth, 70, 20, 210),
    labelHeightMm: numberSetting(input.labelHeightMm || input.labelHeight, 28, 12, 140),
    qrSizeMm: numberSetting(input.qrSizeMm || input.qrSize, 20, 8, 90),
    partFontSize: numberSetting(input.partFontSize, 12, 6, 32),
    binFontSize: numberSetting(input.binFontSize, 18, 6, 24),
    boldText: input.boldText !== false && String(input.boldText || 'true').toLowerCase() !== 'false',
    printArea: ['full', 'custom'].includes(String(input.printArea || '').toLowerCase()) ? String(input.printArea).toLowerCase() : 'full',
    copies: numberSetting(input.copies, 1, 1, 100)
  };
}

function binLabelQrValue(item = {}) {
  const identityType = upper(item.identityType || item.labelType || 'BIN');
  const identityValue = upper(item.vin || item.vinNo || item.binNumber || item.bin);
  if (identityType === 'VIN') return `VIN:${identityValue}`;
  const partNumbers = (Array.isArray(item.partNumbers) && item.partNumbers.length
    ? item.partNumbers
    : Array.isArray(item.parts)
      ? item.parts.map((part) => part.partNumber)
      : [item.partNumber])
    .map(normalizePart)
    .filter(Boolean);
  const uniqueParts = Array.from(new Set(partNumbers));
  if (!uniqueParts.length) return `BIN:${identityValue}`;
  const partField = uniqueParts.length === 1
    ? `PART=${uniqueParts[0]}`
    : `PARTS=${uniqueParts.join(',')}`;
  return `BIN=${identityValue}|${partField}`;
}

function publicPart(row) {
  return {
    partNumber: row.partNumber,
    partDescription: row.partDescription || '',
    category: row.category || '',
    productCategory: row.category || '',
    availableQty: row.availableQty || 0,
    quantity: row.availableQty || 0,
    currentBin: row.currentBin || '',
    dealerCode: row.dealerCode || ''
  };
}

async function groupedPartsFromAvailableStock(scope, options = {}) {
  const snapshot = await require('../services/QrAvailableStockService').getAvailableQrStock(scope.dealerCode);
  // Historical audits are intentionally handled by the normal query path.
  if (clean(snapshot?.scope?.auditId) !== clean(scope.auditId)) return null;
  const sourceBins = (options.sourceBins || []).map(upper).filter(Boolean);
  const partNeedle = options.partNumber ? normalizePart(options.partNumber) : '';
  const byBinPart = new Map();
  for (const part of snapshot.parts || []) {
    const bin = upper(part.binLocation);
    const partNumber = part.partNumber || '';
    const normalizedPart = normalizePart(partNumber);
    const quantity = Number(part.qty || 0);
    if (!(quantity > 0) || !bin || !normalizedPart) continue;
    if (sourceBins.length && !sourceBins.includes(bin)) continue;
    if (partNeedle && !normalizedPart.includes(partNeedle)) continue;
    const key = `${bin}::${normalizedPart}`;
    const existing = byBinPart.get(key);
    if (existing) existing.availableQty += quantity;
    else byBinPart.set(key, {
      partNumber,
      partDescription: part.partDescription || '',
      category: part.category || '',
      currentBin: bin,
      availableQty: quantity,
      dealerCode: scope.dealerCode
    });
  }
  const rows = Array.from(byBinPart.values());
  if (options.includeMasterFields && rows.length) {
    const partNumbers = Array.from(new Set(rows.filter(row => !row.partDescription || !row.category)
      .map(row => normalizePart(row.partNumber)).filter(Boolean)));
    if (partNumbers.length) {
      const [catalogueRows, partMasterRows] = await Promise.all([
        MasterCatalogue.find({ normalizedPartNumber: { $in: partNumbers } })
          .select('normalizedPartNumber partNumber partDescription partName productCategory category').lean(),
        MasterPart.find({ normalizedPartNumber: { $in: partNumbers } })
          .select('normalizedPartNumber partNumber partDescription partName productCategory category').lean()
      ]);
      const byPart = new Map();
      [...catalogueRows, ...partMasterRows].forEach((master) => {
        const key = normalizePart(master.normalizedPartNumber || master.partNumber);
        if (key) byPart.set(key, master);
      });
      rows.forEach((row) => {
        const master = byPart.get(normalizePart(row.partNumber)) || {};
        row.partDescription ||= master.partDescription || master.partName || '';
        row.category ||= master.productCategory || master.category || '';
      });
    }
  }
  return rows.map(publicPart);
}

async function resolveTransferAuditId(dealerCode, requestedAuditId = '') {
  const requested = clean(requestedAuditId);
  if (requested && requested.toLowerCase() !== 'active') return requested;
  const scope = await resolveCurrentAudit(dealerCode);
  return clean(scope.auditId === '__NO_AUDIT_SELECTED__' ? '' : scope.auditId);
}

async function groupedParts(dealerCode, fromBin = '', auditId = '', options = {}) {
  const sourceBins = (options.sourceBins || (fromBin ? [fromBin] : []))
    .map(upper).filter((bin) => bin && bin !== 'ALL');
  if (!clean(dealerCode)) return [];
  const currentAuditId = clean(auditId) || await resolveTransferAuditId(dealerCode);
  if (!currentAuditId) return [];
  const scope = { dealerCode: upper(dealerCode), auditId: currentAuditId };
  if (options.useAvailableStockSnapshot) {
    const cachedParts = await groupedPartsFromAvailableStock(scope, options);
    if (cachedParts) return cachedParts;
  }
  const filter = applyTransactionScanFilter({ dealerCode: scope.dealerCode, auditId: scope.auditId });
  const clauses = [];
  if (sourceBins.length) {
    const binPatterns = sourceBins.map(binRegex);
    clauses.push({ $or: ['binLocation', 'bin', 'currentBin', 'stockDeductedFromBin', 'sourceBin', 'returnedToBin']
      .map((field) => ({ [field]: { $in: binPatterns } })) });
  }
  if (options.partNumber) {
    const partPattern = new RegExp(escapeRegExp(options.partNumber), 'i');
    clauses.push({ $or: PART_NUMBER_FIELDS.map((field) => ({ [field]: { $regex: partPattern } })) });
  }
  if (clauses.length) filter.$and = (filter.$and || []).concat(clauses);
  const records = await Inventory.find(filter)
    .select('dealerCode auditId uniqueScanId scanId syncKey clientScanId clientSyncKey qrFingerprint rawUpiHash normalizedPartNumber partNumber part partNo extractedPartNumber partDescription partName description productCategory category dlc currentCatalogueDLC mrp valuationMRP currentCatalogueMRP masterFound masterMatch isMasterMatched warnings remarks scanType movementType type qty quantity fittedQty fittedStatus status scanStatus syncStatus isDeleted deletedAt isReversed reversedAt isDuplicate isLocalPart binLocation bin currentBin stockDeductedFromBin sourceBin returnedToBin timestamp createdAt')
    .sort({ timestamp: -1, createdAt: -1 }).lean();
  const ledgerBins = calculateInventoryLedger(records, { scope }).binBreakdown;
  // Older scan rows can legitimately lack master display fields. Resolve them
  // from the existing catalogue for the Bin Transfer screen without changing
  // the transaction itself.
  const partNumbers = options.includeMasterFields
    ? Array.from(new Set(ledgerBins.map((row) => normalizePart(row.partNumber)).filter(Boolean)))
    : [];
  const catalogueRows = partNumbers.length
    ? await MasterCatalogue.find({ normalizedPartNumber: { $in: partNumbers } })
      .select('normalizedPartNumber partNumber partDescription partName productCategory category').lean()
    : [];
  const partMasterRows = partNumbers.length
    ? await MasterPart.find({ normalizedPartNumber: { $in: partNumbers } })
      .select('normalizedPartNumber partNumber partDescription partName productCategory category').lean()
    : [];
  const masterByPart = new Map();
  [...catalogueRows, ...partMasterRows].forEach((row) => {
    const key = normalizePart(row.normalizedPartNumber || row.partNumber);
    if (key) masterByPart.set(key, row);
  });
  const scanParts = ledgerBins
    .filter((row) => Number(row.availableQty) > 0
      && (!sourceBins.length || sourceBins.includes(upper(row.binLocation)))
      && (!options.partNumber || normalizePart(row.partNumber).includes(normalizePart(options.partNumber))))
    .map((row) => {
      const master = masterByPart.get(normalizePart(row.partNumber)) || {};
      return publicPart({
      partNumber: row.partNumber,
      partDescription: row.partDescription || master.partDescription || master.partName || '',
      category: row.category || master.productCategory || master.category || '',
      availableQty: row.availableQty,
      currentBin: row.binLocation,
      dealerCode: scope.dealerCode
      });
    });
  const localWhere = {
    dealerCode: scope.dealerCode,
    referenceAuditId: scope.auditId,
    status: 'ACTIVE',
    deletedAt: null,
    binLocation: { not: '' }
  };
  if (sourceBins.length) localWhere.OR = sourceBins.map((bin) => ({ binLocation: { equals: bin, mode: 'insensitive' } }));
  if (options.partNumber) localWhere.normalizedPartNumber = { contains: normalizePartNumber(options.partNumber) };
  const localRows = await getPrismaClient().localPartEntry.findMany({ where: localWhere });
  const byBinPart = new Map();
  scanParts.forEach((part) => byBinPart.set(`${upper(part.currentBin)}::${normalizePart(part.partNumber)}`, { ...part }));
  localRows.forEach((entry) => {
    const bin = upper(entry.binLocation);
    const partNumber = entry.partNumber || entry.normalizedPartNumber;
    const key = `${bin}::${normalizePart(partNumber)}`;
    const previous = byBinPart.get(key);
    const quantity = Number(entry.quantity || 0);
    if (previous) {
      previous.availableQty = Number(previous.availableQty || 0) + quantity;
      previous.quantity = previous.availableQty;
      return;
    }
    byBinPart.set(key, publicPart({
      partNumber,
      partDescription: entry.partDescription,
      category: entry.category,
      availableQty: quantity,
      currentBin: bin,
      dealerCode: scope.dealerCode
    }));
  });
  return Array.from(byBinPart.values())
    .filter((part) => Number(part.availableQty) > 0
      && (!sourceBins.length || sourceBins.includes(upper(part.currentBin)))
      && (!options.partNumber || normalizePart(part.partNumber).includes(normalizePart(options.partNumber))));
}

function selectedLabelKey(item = {}) {
  return `${upper(item.binNumber || item.bin || item.currentBin)}::${normalizePart(item.partNumber)}`;
}

async function labelPartsForBins(dealerCode, bins = [], partNumbers = [], selectedItems = []) {
  const auditId = await resolveTransferAuditId(dealerCode);
  const availableBins = new Set((await dealerBins(dealerCode, auditId)).fromBins.map((bin) => upper(bin.binCode)));
  const partFilter = new Set(partNumbers.map(normalizePart).filter(Boolean));
  const selectedFilter = new Set((Array.isArray(selectedItems) ? selectedItems : []).map(selectedLabelKey).filter((key) => key !== '::'));
  const rows = [];
  for (const bin of bins) {
    if (!availableBins.has(upper(bin))) continue;
    const parts = await groupedParts(dealerCode, bin, auditId);
    parts.forEach((part) => {
      if (partFilter.size && !partFilter.has(normalizePart(part.partNumber))) return;
      if (selectedFilter.size && !selectedFilter.has(selectedLabelKey({ binNumber: part.currentBin || bin, partNumber: part.partNumber }))) return;
      rows.push({
        dealerCode,
        binNumber: part.currentBin || bin,
        partNumber: part.partNumber,
        partDescription: part.partDescription || '',
        productCategory: part.productCategory || part.category || '',
        availableQty: Number(part.availableQty || part.quantity || 0)
      });
    });
  }
  return rows.sort((a, b) => String(a.binNumber).localeCompare(String(b.binNumber), undefined, { numeric: true }) || String(a.partNumber).localeCompare(String(b.partNumber), undefined, { numeric: true }));
}

function maxPartsPerBinLabel(settings = {}) {
  const labelHeight = Number(settings.labelHeightMm || 28);
  const partFont = Number(settings.partFontSize || 12);
  const availableMm = Math.max(8, labelHeight - 5);
  const lineHeightMm = Math.max(2.6, partFont * 0.42);
  return Math.max(1, Math.floor(availableMm / lineHeightMm));
}

function groupedBinLabelItems(parts = [], settings = {}) {
  const maxParts = maxPartsPerBinLabel(settings);
  const byBin = new Map();
  parts.forEach((part) => {
    const binNumber = upper(part.binNumber || part.bin);
    if (!binNumber) return;
    if (!byBin.has(binNumber)) byBin.set(binNumber, []);
    byBin.get(binNumber).push(part);
  });

  const items = [];
  Array.from(byBin.entries())
    .sort(([left], [right]) => left.localeCompare(right, undefined, { numeric: true }))
    .forEach(([binNumber, binParts]) => {
      const sortedParts = binParts
        .slice()
        .sort((a, b) => String(a.partNumber).localeCompare(String(b.partNumber), undefined, { numeric: true }));
      for (let index = 0; index < sortedParts.length; index += maxParts) {
        const chunk = sortedParts.slice(index, index + maxParts);
        items.push({
          dealerCode: chunk[0]?.dealerCode || '',
          binNumber,
          parts: chunk.map((part) => ({
            partNumber: normalizePart(part.partNumber),
            partDescription: clean(part.partDescription),
            availableQty: Number(part.availableQty || 0)
          })),
          partNumbers: chunk.map((part) => normalizePart(part.partNumber)).filter(Boolean),
          chunkNo: Math.floor(index / maxParts) + 1,
          totalChunks: Math.ceil(sortedParts.length / maxParts)
        });
        items[items.length - 1].qrValue = binLabelQrValue(items[items.length - 1]);
      }
    });
  return items;
}

async function transferPartInTransaction({ dealerCode, auditId = '', fromBin, toBin, partNumber, qty, transferType, transferRequestId = '', req }) {
  const cleanPart = normalizePart(partNumber);
  const requestedQty = Number(qty);
  if (!dealerCode) throw new Error('Dealer required');
  if (!fromBin || !toBin) throw new Error('Source Bin and Transfer To Bin are required');
  if (fromBin.toUpperCase() === toBin.toUpperCase()) throw new Error('Source Bin and Transfer To Bin cannot be same');
  if (!cleanPart) throw new Error('Part Number is required');
  if (!Number.isFinite(requestedQty) || requestedQty <= 0) throw new Error('Qty to transfer must be greater than 0');

  await require('../services/DealerBinService').ensureActiveDealerBin(dealerCode, toBin);
  const availablePart = (await groupedParts(dealerCode, fromBin, auditId)).find((part) => normalizePart(part.partNumber) === cleanPart);
  const netAvailableQty = Number((availablePart && (availablePart.availableQty || availablePart.quantity)) || 0);
  if (netAvailableQty <= 0) throw new Error('No available qty found for selected part in Source Bin');
  if (requestedQty > netAvailableQty) throw new Error('Qty cannot be greater than available qty');

  const reportCompatibleFilter = applyTransactionScanFilter({
    dealerCode,
    auditId,
    $and: [
      { $or: PART_NUMBER_FIELDS.map((field) => ({ [field]: cleanPart })) },
      { $or: ['binLocation', 'bin', 'currentBin', 'stockDeductedFromBin', 'sourceBin', 'returnedToBin']
        .map((field) => ({ [field]: binRegex(fromBin) })) }
    ]
  });
  const ledgerRows = await Inventory.find(reportCompatibleFilter)
    .select('dealerCode auditId normalizedPartNumber partNumber part partNo extractedPartNumber masterFound masterMatch isMasterMatched warnings remarks scanType movementType type qty quantity fittedQty fittedStatus status scanStatus syncStatus isDeleted deletedAt isReversed reversedAt isDuplicate binLocation bin currentBin stockDeductedFromBin sourceBin returnedToBin upiCode upiNo upiId dlc currentCatalogueDLC mrp valuationMRP currentCatalogueMRP timestamp createdAt partDescription partName')
    .sort({ timestamp: -1, createdAt: -1 }).lean();
  const records = ledgerRows.filter((record) => {
    const recordPart = normalizePart(firstNonBlankValue(record, PART_NUMBER_FIELDS));
    const recordType = stockMovementType(record);
    const recordBin = stockMovementBin(record);
    return recordPart === cleanPart && recordBin === upper(fromBin)
      && ['INWARD', 'AUDIT', 'FITTED_RETURN'].includes(recordType);
  }).sort((a, b) => new Date(a.timestamp || a.createdAt || 0) - new Date(b.timestamp || b.createdAt || 0));

  const movableQty = records.reduce((sum, record) => sum + Number(record.qty || record.quantity || 0), 0);
  const localPartDb = getPrismaClient();
  const localRows = await localPartDb.localPartEntry.findMany({
    where: {
      dealerCode: upper(dealerCode), referenceAuditId: auditId || null,
      normalizedPartNumber: normalizePartNumber(cleanPart), binLocation: { equals: upper(fromBin), mode: 'insensitive' },
      status: 'ACTIVE', deletedAt: null
    },
    orderBy: { createdAt: 'asc' }
  });
  const localQty = localRows.reduce((sum, row) => sum + Number(row.quantity || 0), 0);
  if (requestedQty > movableQty + localQty) throw new Error('Qty cannot be greater than available qty');

  let remaining = Math.min(requestedQty, movableQty);
  let partDescription = '';
  const sourceScanIds = [];
  const movedScanIds = [];
  for (const record of records) {
    if (remaining <= 0) break;
    const recordQty = Number(record.qty || record.quantity || 0);
    if (recordQty <= 0) continue;
    partDescription = partDescription || record.partDescription || record.partName || '';
    sourceScanIds.push(String(record._id || record.id));

    if (recordQty <= remaining) {
      await Inventory.updateOne(
        { _id: record._id, dealerCode: upper(dealerCode), auditId },
        { $set: {
          binLocation: toBin,
          bin: toBin,
          ...(record.upiCode || record.upiNo || record.upiId
            ? { currentBin: upper(toBin), currentLocationType: 'BIN', upiStatus: 'AVAILABLE' }
            : {})
        } }
      );
      movedScanIds.push(String(record._id || record.id));
      remaining -= recordQty;
    } else {
      const movedQty = remaining;
      await Inventory.updateOne(
        { _id: record._id, dealerCode: upper(dealerCode), auditId },
        { $set: { qty: recordQty - movedQty, quantity: recordQty - movedQty } }
      );
      const clone = { ...record };
      delete clone._id;
      delete clone.createdAt;
      delete clone.updatedAt;
      clone.uniqueScanId = `TRANSFER-${Date.now()}-${randomUUID()}`;
      clone.scanId = clone.uniqueScanId;
      clone.syncKey = clone.uniqueScanId;
      clone.qty = movedQty;
      clone.quantity = movedQty;
      clone.transferOriginScanId = String(record._id || record.id);
      clone.binLocation = toBin;
      clone.bin = toBin;
      if (clone.upiCode || clone.upiNo || clone.upiId) {
        clone.currentBin = upper(toBin);
        clone.currentLocationType = 'BIN';
        clone.upiStatus = 'AVAILABLE';
      }
      clone.timestamp = new Date();
      const movedRecord = await Inventory.create(clone);
      movedScanIds.push(String(movedRecord._id || movedRecord.id || clone._id || ''));
      remaining = 0;
    }
  }

  remaining = requestedQty - Math.min(requestedQty, movableQty);
  for (const row of localRows) {
    if (remaining <= 0) break;
    const rowQty = Number(row.quantity || 0);
    if (rowQty <= 0) continue;
    partDescription = partDescription || row.partDescription || '';
    const moveQty = Math.min(rowQty, remaining);
    const localId = `LOCAL-${row.id}`;
    sourceScanIds.push(localId);
    if (moveQty >= rowQty) {
      await localPartDb.localPartEntry.update({ where: { id: row.id }, data: { binLocation: upper(toBin) } });
      movedScanIds.push(localId);
    } else {
      await localPartDb.localPartEntry.update({ where: { id: row.id }, data: { quantity: new Prisma.Decimal(rowQty - moveQty) } });
      const { id, createdAt, updatedAt, ...localData } = row;
      const movedRow = await localPartDb.localPartEntry.create({
        data: { ...localData, binLocation: upper(toBin), quantity: new Prisma.Decimal(moveQty) }
      });
      movedScanIds.push(`LOCAL-${movedRow.id}`);
    }
    remaining -= moveQty;
  }
  if (remaining > 0) throw new Error('Available quantity changed. Refresh the parts list and try again.');

  const history = await BinTransferHistory.create({
    transferId: `BT-${Date.now()}-${randomUUID().slice(0, 8).toUpperCase()}`,
    ...(transferRequestId ? { transferRequestId } : {}),
    dealerCode,
    auditId,
    fromBin,
    toBin,
    partNumber: cleanPart,
    partDescription,
    qty: requestedQty,
    sourceScanIds: Array.from(new Set(sourceScanIds)),
    movedScanIds: Array.from(new Set(movedScanIds.filter(Boolean))),
    transferType,
    transferredBy: userName(req),
    transferredAt: new Date()
  });

  return history;
}

async function transferPart(input) {
  // Inventory edits and their history row must commit or roll back together.
  // PostgreSQL serializable transactions also make concurrent availability
  // checks retry against the newly committed stock state.
  return withDatabaseTransaction(() => transferPartInTransaction(input));
}

async function transferPartsAtomically({ dealerCode, auditId = '', transfers = [], transferType = 'multiple', transferRequestId = '', newDestinationBin = '', singleBinTransfer = false, req }) {
  return withDatabaseTransaction(async () => {
    if (transferRequestId) {
      const prior = await BinTransferHistory.findOne({ dealerCode: upper(dealerCode), auditId, transferRequestId }).lean();
      if (prior) {
        const error = new Error('This transfer request has already been processed. Refresh the parts list before trying again.');
        error.status = 409;
        throw error;
      }
    }
    let destinationSet;
    const explicitNewDestination = upper(newDestinationBin);
    if (singleBinTransfer) {
      const destination = upper(transfers[0]?.toBin);
      const result = await lookupTransferBin(dealerCode, auditId, destination, { destination: true });
      destinationSet = new Set(result.bin ? [destination] : []);
    } else {
      const { toBins } = await dealerBins(upper(dealerCode), auditId);
      destinationSet = new Set(toBins.map((bin) => upper(bin.binCode)));
      if (explicitNewDestination) destinationSet.add(explicitNewDestination);
    }
    // A bulk operation may contain parts from several source bins.  A bin
    // used as the source of *any* selected part is not a valid shared target;
    // otherwise an "All bins" transfer can silently create a circular move.
    const selectedSourceBins = new Set(transfers.map((item) => upper(item.fromBin)).filter(Boolean));
    for (const item of transfers) {
      if (selectedSourceBins.has(upper(item.toBin))) {
        throw new Error(`Destination bin ${item.toBin} is one of the selected source bins. Choose an active bin outside the selected source bins, or create a new destination bin.`);
      }
      if (!destinationSet.has(upper(item.toBin))) throw new Error(`Destination bin ${item.toBin} is not available for dealer ${upper(dealerCode)}`);
    }
    const history = [];
    for (const item of transfers) {
      history.push(await transferPartInTransaction({
        ...item,
        dealerCode: upper(dealerCode),
        auditId,
        transferType,
        transferRequestId,
        req
      }));
    }
    for (const code of new Set(transfers.map(item => upper(item.toBin)))) {
      await Bin.findOneAndUpdate({ dealerCode: upper(dealerCode), binCode: code,
        creationSource: 'EXPLICIT_TRANSFER_DESTINATION' },
      { $set: { creationSource: 'STOCK_LEDGER' } }, { new: true });
    }
    return history;
  });
}

function publishTransferRefresh(req, dealerCode, auditId) {
  invalidateCache({ tags: ['inventory', 'scans', 'reports', 'dashboard', 'reconciliation', 'bins'], scope: { dealerCode, auditId } });
  req.io?.emit('scan:saved');
  req.io?.emit('reports:update', { reason: 'bin-transfer', dealerCode, auditId });
}

async function dealerBins(dealerCode, auditId = '') {
  // Source, destination, labels and reports must start from this one ledger.
  // A Bin Master identity without positive stock is historical/configuration
  // data, never an operational bin option.
  const { bins } = await centralBins.activeLedger(dealerCode, { auditId });
  const stocked = new Set(bins.map(bin => upper(bin.binCode)));
  const createdDestinations = await Bin.find({ dealerCode: upper(dealerCode), active: true,
    isArchived: { $ne: true }, creationSource: 'EXPLICIT_TRANSFER_DESTINATION' }).lean();
  const newBins = createdDestinations.filter(bin => {
    const code = upper(bin.binCode);
    return bin.active !== false && !bin.isArchived && bin.creationSource === 'EXPLICIT_TRANSFER_DESTINATION'
      && code && code.length <= 100 && !['NULL', 'UNDEFINED', 'N/A', '-'].includes(code) && !stocked.has(code);
  }).map(bin => ({ ...bin, binCode: upper(bin.binCode), availableQty: 0 }));
  return { fromBins: bins, toBins: [...bins, ...newBins], orphanedStockBins: [] };
}

// Exact-bin lookup for the operator workspace. Do not build the dealer-wide
// active ledger or return a list of all bins for a single-bin search.
function validTransferBinCode(value) {
  const code = upper(value);
  return Boolean(code && code.length <= 100 && !/[\r\n\t,;]/.test(code)
    && !['ALL', 'NULL', 'UNDEFINED', 'N/A', '-'].includes(code));
}

async function lookupTransferBin(dealerCode, auditId, binCode, { destination = false, includeMasterFields = false } = {}) {
  const code = upper(binCode);
  if (!auditId || !validTransferBinCode(code)) return { bin: null, parts: [] };
  // The existing transfer ledger query scopes accepted movements and local
  // entries to this exact bin before calculating available quantities.
  const parts = await groupedParts(dealerCode, code, auditId, { includeMasterFields });
  const availableQty = parts.reduce((sum, part) => sum + Number(part.availableQty || 0), 0);
  const master = destination ? await Bin.findOne({ dealerCode: upper(dealerCode), binCode: code }).lean() : null;
  const explicitDestination = destination && master?.active !== false && !master?.isArchived
    && master?.creationSource === 'EXPLICIT_TRANSFER_DESTINATION';
  const activeDestination = master && master.active !== false && !master.isArchived;
  const eligible = destination
    ? activeDestination && (availableQty > 0 || explicitDestination)
    : availableQty > 0;
  return { bin: eligible ? { binCode: code, availableQty, explicitDestination: Boolean(explicitDestination) } : null,
    parts: eligible && !destination ? parts : [] };
}

router.get('/search-bin', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = upper(req.query.dealerCode);
    const binCode = upper(req.query.binCode);
    const role = clean(req.query.role);
    if (!dealerCode || dealerCode === 'ALL' || !validTransferBinCode(binCode) || !['source', 'destination'].includes(role)) {
      return res.status(400).json({ success: false, message: 'Select one dealer and enter one exact bin code.' });
    }
    const sourceBin = upper(req.query.sourceBin);
    if (role === 'destination' && (!validTransferBinCode(sourceBin) || sourceBin === binCode)) {
      return res.status(400).json({ success: false, message: 'Select a different destination from the source bin.' });
    }
    const access = await auth.validateUserDealerAccess(req.user, dealerCode);
    if (!access.allowed) return res.status(403).json({ success: false, message: 'Unauthorized dealer access.' });
    const auditId = await resolveTransferAuditId(dealerCode, req.query.auditId);
    const result = await lookupTransferBin(dealerCode, auditId, binCode, {
      destination: role === 'destination', includeMasterFields: role === 'source'
    });
    return res.json({ success: true, auditId, ...result,
      message: result.bin ? '' : `No eligible ${role} bin ${binCode} for this dealer.` });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

async function destinationBinsForDealer(dealerCode, sourceBins = [], auditId = '') {
  const { toBins } = await dealerBins(dealerCode, auditId);
  return destinationBinsFromList(toBins, sourceBins);
}

function destinationBinsFromList(toBins = [], sourceBins = []) {
  const activeCodes = toBins.map((bin) => upper(bin.binCode));
  const requested = arrayInput(sourceBins).map(upper).filter(Boolean);
  const excluded = new Set(requested.includes('ALL') ? activeCodes : requested.filter((bin) => bin !== 'ALL'));
  return {
    bins: toBins.filter(bin => !excluded.has(upper(bin.binCode))).map(bin => bin.binCode),
    excludedSourceBins: Array.from(excluded),
    source: 'central_active_bin_ledger'
  };
}

router.get('/dealers', auth.requireAuth, async (req, res) => {
  try {
    const [inventoryDealers, binDealers] = await Promise.all([
      Inventory.distinct('dealerCode', { dealerCode: { $nin: [null, ''] } }),
      Bin.distinct('dealerCode', { dealerCode: { $nin: [null, ''] }, active: { $ne: false } })
    ]);
    const dealers = Array.from(new Set([...inventoryDealers, ...binDealers].map(upper).filter(Boolean))).sort();
    return res.json({ success: true, dealers });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/source-bins', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = upper(req.query.dealerCode);
    if (!dealerCode) return res.status(400).json({ success: false, message: 'Dealer required' });
    const auditId = await resolveTransferAuditId(dealerCode, req.query.auditId);
    const { fromBins } = await dealerBins(dealerCode, auditId);
    return res.json({ success: true, auditId, bins: fromBins, fromBins, sourceBins: fromBins, source: 'current_stock' });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

async function destinationBinsHandler(req, res) {
  try {
    const dealerCode = upper(req.query.dealerCode);
    if (!dealerCode) return res.status(400).json({ success: false, message: 'Dealer required' });
    const sourceBins = arrayInput(req.query.sourceBins || req.query.sourceBin || req.query.fromBins || req.query.fromBin);
    const auditId = await resolveTransferAuditId(dealerCode, req.query.auditId);
    const result = await destinationBinsForDealer(dealerCode, sourceBins, auditId);
    const message = result.bins.length ? '' : 'No eligible existing destination bin. Every active bin is selected as a source; create a new destination bin or change the selected parts.';
    return res.json({
      success: true,
      bins: result.bins,
      toBins: result.bins,
      destinationBins: result.bins,
      excludedSourceBins: result.excludedSourceBins,
      source: result.source,
      message
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

router.get('/destination-bins', auth.requireAuth, destinationBinsHandler);
router.get('/to-bins', auth.requireAuth, destinationBinsHandler);

// This deliberate action is the only way to nominate a zero-stock location
// as a transfer destination.  It remains absent from normal dropdowns until
// its first part is transferred in and the stock ledger activates it.
router.post('/destination-bins', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = upper(req.body.dealerCode);
    const binCode = upper(req.body.binCode || req.body.destinationBin || req.body.newDestinationBin);
    if (!dealerCode || !binCode) return res.status(400).json({ success: false, message: 'Dealer code and new destination bin are required.' });
    let alreadyStocked;
    if (req.body.singleBinTransfer === true) {
      if (dealerCode === 'ALL' || !validTransferBinCode(binCode)) {
        return res.status(400).json({ success: false, message: 'Enter one valid destination bin code.' });
      }
      const access = await auth.validateUserDealerAccess(req.user, dealerCode);
      if (!access.allowed) return res.status(403).json({ success: false, message: 'Unauthorized dealer access.' });
      const auditId = await resolveTransferAuditId(dealerCode);
      alreadyStocked = Boolean((await lookupTransferBin(dealerCode, auditId, binCode)).bin);
    } else {
      const { bins: activeBins } = await centralBins.activeLedger(dealerCode);
      alreadyStocked = activeBins.some(bin => upper(bin.binCode) === binCode);
    }
    if (alreadyStocked) {
      return res.status(409).json({ success: false, message: `Bin ${binCode} already has stock. Choose it from the regular destination list if eligible.` });
    }
    const result = await centralBins.create(dealerCode, binCode, {
      creationSource: 'EXPLICIT_TRANSFER_DESTINATION', reactivateEmpty: true
    });
    return res.json({ success: true, binCode, bin: { ...result.bin, binCode, availableQty: 0, active: true },
      message: `${binCode} is active and available as a destination.` });
  } catch (error) { return res.status(error.status || 500).json({ success: false, message: error.message }); }
});

router.get('/bins', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = upper(req.query.dealerCode);
    if (!dealerCode) return res.status(400).json({ success: false, message: 'Dealer required' });
    const auditId = await resolveTransferAuditId(dealerCode, req.query.auditId);
    const binData = await dealerBins(dealerCode, auditId);
    // A source bin must contain positive available stock. Master-only bins
    // remain valid destinations, but should not appear as transferable stock.
    const bins = binData.fromBins;
    // Both pickers use the current live-stock result. Bin Master records with
    // no parts are historical/configuration locations, not active transfer
    // locations.
    const allBins = binData.toBins;
    const sourceBins = arrayInput(req.query.sourceBins || req.query.sourceBin || req.query.fromBins || req.query.fromBin);
    // dealerBins already computed the live ledger for the source list. Reuse
    // that exact result for destinations instead of running the full stock
    // ledger query a second time on every Bin Transfer page load.
    const destinationData = destinationBinsFromList(binData.toBins, sourceBins);
    const destinationBins = destinationData.bins;
    const message = destinationBins.length ? '' : 'No eligible existing destination bin. Create a new destination bin or change the selected source bins.';
    return res.json({
      success: true,
      auditId,
      bins,
      sourceBins: bins,
      allBins,
      fromBins: bins,
      toBins: binData.toBins,
      destinationBins,
      destinationSource: destinationData.source,
      excludedSourceBins: destinationData.excludedSourceBins,
      dataIntegrityExceptions: binData.orphanedStockBins,
      message
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/delete-stock', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const dealerCode = upper(req.body.dealerCode);
    if (!dealerCode) return res.status(400).json({ success: false, message: 'Dealer required' });
    const auditId = await resolveTransferAuditId(dealerCode, req.body.auditId);

    const items = Array.isArray(req.body.items) ? req.body.items.map((item) => ({
      bin: upper(item?.bin || item?.currentBin),
      partNumber: normalizePart(item?.partNumber)
    })).filter((item) => item.bin && item.partNumber) : [];
    const binCodes = Array.from(new Set((Array.isArray(req.body.binCodes) ? req.body.binCodes : [])
      .map(upper).filter(Boolean)));
    if (!items.length && !binCodes.length) {
      return res.status(400).json({ success: false, message: 'Select a bin or part stock row to delete.' });
    }
    if (items.length && !auditId) {
      return res.status(400).json({ success: false, message: 'No active audit is selected for deleting part stock.' });
    }

    if (binCodes.length) {
      const result = await centralBins.removeMatching({ dealerCode, binCode: { $in: binCodes } });
      return res.json({ success: true, auditId, deletedCount: 0, binsDeleted: result.deletedCount,
        archivedCount: result.archivedCount, masterUpdated: 0, bins: binCodes });
    }

    const targets = new Set([
      ...binCodes.map((bin) => `${bin}::`),
      ...items.map((item) => `${item.bin}::${item.partNumber}`)
    ]);
    const targetBins = Array.from(new Set([...binCodes, ...items.map((item) => item.bin)]));
    const binPatterns = targetBins.map(binRegex);
    const candidates = auditId ? await Inventory.find({
      dealerCode,
      ...(auditId ? { auditId } : {}),
      isDeleted: { $ne: true },
      deletedAt: null,
      $or: [
        { binLocation: { $in: binPatterns } },
        { bin: { $in: binPatterns } },
        { currentBin: { $in: binPatterns } },
        { returnedToBin: { $in: binPatterns } },
        { stockDeductedFromBin: { $in: binPatterns } },
        { sourceBin: { $in: binPatterns } }
      ]
    }).lean() : [];
    const deletableIds = candidates.filter((row) => {
      if (!activeStockTransaction(row)) return false;
      const movement = stockMovementType(row);
      if (!['INWARD', 'AUDIT', 'FITTED_RETURN'].includes(movement)) return false;
      const bin = upper(stockMovementBin(row));
      const partNumber = normalizePart(row.normalizedPartNumber || row.partNumber || row.part || row.partNo);
      return targets.has(`${bin}::`) || targets.has(`${bin}::${partNumber}`);
    }).map((row) => row._id || row.id).filter(Boolean);

    const result = await withDatabaseTransaction(async () => {
      const deleted = deletableIds.length
        ? await scanModification.softDeleteScans({ _id: { $in: deletableIds } }, req, {
          reason: 'Bin inventory removal',
          remarks: `Removed stock from bin(s): ${targetBins.join(', ')}`
        })
        : { deletedCount: 0 };
      let binsDeleted = 0;
      let masterUpdated = 0;
      if (binCodes.length) {
        const [binResult, masterResult] = await Promise.all([
          Bin.deleteMany({ dealerCode, binCode: { $in: binCodes } }),
          MasterPart.updateMany({ dealerCode, $or: binCodes.flatMap((bin) => [
            { bin: binRegex(bin) }, { binLocation: binRegex(bin) }
          ]) }, { $set: { bin: '', binLocation: '' } })
        ]);
        binsDeleted = binResult.deletedCount || 0;
        masterUpdated = masterResult.modifiedCount || 0;
      }
      return { deletedCount: deleted.deletedCount || 0, binsDeleted, masterUpdated };
    });

    invalidateCache({ tags: ['inventory', 'scans', 'reports', 'bins', 'master', 'dashboard'], scope: { dealerCode, auditId } });
    if (req.io && typeof req.io.emit === 'function' && binCodes.length) {
      req.io.emit('master:update', { dealerCode, scope: 'bins' });
    }
    return res.json({ success: true, auditId, ...result, bins: binCodes });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.get('/parts', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = upper(req.query.dealerCode);
    const requestedBins = arrayInput(req.query.sourceBins || req.query.bins);
    const singleBin = clean(req.query.binLocation || req.query.sourceBin || req.query.fromBin);
    const fromBins = requestedBins.length ? requestedBins : (singleBin && !/^all$/i.test(singleBin) ? [singleBin] : []);
    const partNumber = normalizePart(req.query.partNumber);
    if (!dealerCode) return res.status(400).json({ success: false, message: 'Dealer required' });
    if (!fromBins.length && !/^all$/i.test(singleBin)) {
      return res.status(400).json({ success: false, message: 'Select one or more Source Bins first' });
    }
    const auditId = await resolveTransferAuditId(dealerCode, req.query.auditId);
    const parts = await groupedParts(dealerCode, '', auditId, {
      sourceBins: fromBins, partNumber, includeMasterFields: true,
      useAvailableStockSnapshot: fromBins.length === 0
    });
    if (req.query.format === 'excel') {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Available Scanned Parts');
      sheet.columns = [
        { header: 'Part Number', key: 'partNumber', width: 22 },
        { header: 'Part Description', key: 'partDescription', width: 34 },
        { header: 'Product Category', key: 'productCategory', width: 22 },
        { header: 'Current Bin', key: 'currentBin', width: 16 },
        { header: 'Available Qty', key: 'availableQty', width: 14 },
        { header: 'Dealer Code', key: 'dealerCode', width: 14 }
      ];
      parts.forEach((part) => sheet.addRow(part));
      sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153A5B' } };
      const buffer = await workbook.xlsx.writeBuffer();
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="Daksh_Bin_Transfer_Parts.xlsx"');
      return res.send(Buffer.from(buffer));
    }
    return res.json({ success: true, auditId, parts, data: parts, count: parts.length });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/label-parts', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = upper(req.query.dealerCode);
    const bins = arrayInput(req.query.bins || req.query.binNumbers || req.query.binLocation || req.query.sourceBin);
    if (!dealerCode) return res.status(400).json({ success: false, message: 'Dealer required' });
    if (!bins.length) return res.status(400).json({ success: false, message: 'Select at least one bin' });
    const rows = await labelPartsForBins(dealerCode, bins, arrayInput(req.query.partNumbers || req.query.partNumber));
    return res.json({ success: true, parts: rows, rows, count: rows.length });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/labels/preview', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = upper(req.body.dealerCode);
    const bins = arrayInput(req.body.bins || req.body.binNumbers || req.body.selectedBins);
    const partNumbers = arrayInput(req.body.partNumbers || req.body.selectedParts);
    const selectedItems = Array.isArray(req.body.selectedItems) ? req.body.selectedItems : [];
    if (!dealerCode) return res.status(400).json({ success: false, message: 'Dealer required' });
    if (!bins.length) return res.status(400).json({ success: false, message: 'Select at least one bin' });
    const settings = labelSettings(req.body);
    let groupedItems;
    if (selectedItems.length || partNumbers.length) {
      const parts = await labelPartsForBins(dealerCode, bins, partNumbers, selectedItems);
      if (!parts.length) return res.status(404).json({ success: false, message: 'No available parts found for selected bins' });
      groupedItems = groupedBinLabelItems(parts, settings);
    } else {
      const auditId = await resolveTransferAuditId(dealerCode, req.body.auditId);
      const { fromBins } = await dealerBins(dealerCode, auditId);
      const validBins = new Map(fromBins.map((bin) => [upper(bin.binCode), bin.binCode]));
      const selectedBins = Array.from(new Set(bins.map(upper))).map((bin) => validBins.get(bin)).filter(Boolean);
      if (!selectedBins.length) return res.status(404).json({ success: false, message: 'No valid bins found for selected dealer' });
      groupedItems = selectedBins.map((binNumber) => ({ dealerCode, binNumber, parts: [], partNumbers: [], binOnly: true }));
    }
    const items = [];
    for (const label of groupedItems) {
      const qrValue = label.qrValue || binLabelQrValue(label);
      const dataUrl = await QRCode.toDataURL(qrValue, { margin: 1, width: 360 });
      for (let copy = 1; copy <= settings.copies; copy += 1) {
        items.push({ ...label, qrValue, dataUrl, copyNo: copy });
      }
    }
    return res.json({ success: true, settings, items, count: items.length });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/labels/log', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = upper(req.body.dealerCode);
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    const settings = labelSettings(req.body.settings || req.body);
    if (!dealerCode) return res.status(400).json({ success: false, message: 'Dealer required' });
    if (!items.length) return res.status(400).json({ success: false, message: 'No labels to log' });
    const printedBy = userName(req);
    const printedAt = new Date();
    const rows = items.flatMap((item) => {
      const partNumbers = item.binOnly || (Array.isArray(item.parts) && item.parts.length === 0 && !item.partNumber)
        ? ['']
        : (Array.isArray(item.partNumbers) && item.partNumbers.length
          ? item.partNumbers
          : (Array.isArray(item.parts) ? item.parts.map((part) => part.partNumber) : [item.partNumber]));
      return partNumbers.map((partNumber) => ({
        dealerCode,
        binNumber: upper(item.binNumber || item.bin),
        partNumber: normalizePart(partNumber),
        printedBy,
        printedAt,
        deviceId: clean(req.body.deviceId),
        copies: settings.copies,
        labelWidthMm: settings.labelWidthMm,
        labelHeightMm: settings.labelHeightMm,
        qrSizeMm: settings.qrSizeMm,
        printArea: settings.printArea
      }));
    }).filter((row) => row.binNumber);
    if (!rows.length) return res.status(400).json({ success: false, message: 'No valid labels to log' });
    await BinLabelPrintLog.insertMany(rows);
    return res.json({ success: true, loggedCount: rows.length, printedAt });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/labels/logs', auth.requireAuth, async (req, res) => {
  try {
    const filter = {};
    const dealerCode = upper(req.query.dealerCode);
    if (dealerCode) filter.dealerCode = dealerCode;
    if (req.query.binNumber || req.query.bin) filter.binNumber = binRegex(req.query.binNumber || req.query.bin);
    if (req.query.partNumber) filter.partNumber = { $regex: normalizePart(req.query.partNumber), $options: 'i' };
    const logs = await BinLabelPrintLog.find(filter).sort({ printedAt: -1 }).limit(500).lean();
    if (req.query.format === 'excel') {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Bin Label Print Log');
      sheet.columns = [
        { header: 'Printed Date Time', key: 'printedAt', width: 24 },
        { header: 'Dealer Code', key: 'dealerCode', width: 16 },
        { header: 'Bin Number', key: 'binNumber', width: 16 },
        { header: 'Part Number', key: 'partNumber', width: 22 },
        { header: 'Printed By', key: 'printedBy', width: 22 },
        { header: 'Copies', key: 'copies', width: 10 }
      ];
      logs.forEach((row) => sheet.addRow({ ...row, printedAt: formatIstDateTime(row.printedAt) }));
      sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153A5B' } };
      const buffer = await workbook.xlsx.writeBuffer();
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="Daksh_Bin_Label_Print_Log.xlsx"');
      return res.send(Buffer.from(buffer));
    }
    return res.json({ success: true, logs });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/transfer', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = upper(req.body.dealerCode);
    const fromBin = clean(req.body.sourceBin || req.body.fromBin);
    const defaultToBin = clean(req.body.destinationBin || req.body.toBin);
    const newDestinationBin = req.body.createNewDestination === true
      ? upper(req.body.newDestinationBin || req.body.destinationBin || req.body.toBin)
      : '';
    const fullBinTransfer = Boolean(req.body.fullBinTransfer);
    const singleBinTransfer = req.body.singleBinTransfer === true;
    if (singleBinTransfer) {
      if (!dealerCode || dealerCode === 'ALL' || !validTransferBinCode(fromBin)
        || !validTransferBinCode(defaultToBin) || upper(fromBin) === upper(defaultToBin)) {
        return res.status(400).json({ success: false, message: 'Select one source and one different destination bin.' });
      }
      const access = await auth.validateUserDealerAccess(req.user, dealerCode);
      if (!access.allowed) return res.status(403).json({ success: false, message: 'Unauthorized dealer access.' });
    }
    const selectedParts = Array.isArray(req.body.selectedParts) ? req.body.selectedParts : Array.isArray(req.body.parts) ? req.body.parts : [];
    if (!dealerCode) return res.status(400).json({ success: false, message: 'dealerCode required' });
    if (!fromBin) return res.status(400).json({ success: false, message: 'sourceBin required' });
    const auditId = await resolveTransferAuditId(dealerCode, req.body.auditId);

    const parts = fullBinTransfer ? await groupedParts(dealerCode, fromBin, auditId) : selectedParts;
    if (!fullBinTransfer && !parts.length) return res.status(400).json({ success: false, message: 'selected parts required unless fullBinTransfer=true' });
    if (!parts.length) return res.status(400).json({ success: false, message: 'No parts found in selected Source Bin' });
    const transfers = parts.map((part) => {
      const item = typeof part === 'string' ? { partNumber: part } : part || {};
      return {
        partNumber: item.partNumber || item.part || item.normalizedPartNumber,
        qty: item.qty ?? item.transferQty ?? item.quantity ?? item.availableQty ?? 1,
        fromBin: clean(item.sourceBin || item.fromBin || item.currentBin || fromBin),
        toBin: clean(item.destinationBin || item.toBin || item.transferToBin || defaultToBin)
      };
    });

    if (singleBinTransfer && transfers.some(item => upper(item.fromBin) !== upper(fromBin)
      || upper(item.toBin) !== upper(defaultToBin))) {
      return res.status(400).json({ success: false, message: 'Every selected part must use the same source and destination.' });
    }

    if (newDestinationBin) {
      const destination = await Bin.findOne({ dealerCode, binCode: newDestinationBin }).lean();
      if (!destination || destination.active === false || destination.isArchived) {
        return res.status(400).json({ success: false, message: 'Create the new destination bin with the dedicated Create New Destination Bin action before transferring stock.' });
      }
      if (transfers.some((transfer) => upper(transfer.toBin) !== newDestinationBin)) {
        return res.status(400).json({ success: false, message: 'All selected parts must use the newly created destination bin.' });
      }
    }

    for (const transfer of transfers) {
      if (!clean(transfer.partNumber)) return res.status(400).json({ success: false, message: 'partNumber required for every selected part' });
      if (!transfer.fromBin || /^all$/i.test(transfer.fromBin)) return res.status(400).json({ success: false, message: `Source Bin required for ${transfer.partNumber}` });
      if (!transfer.toBin) return res.status(400).json({ success: false, message: `Transfer To Bin required for ${transfer.partNumber}` });
      if (transfer.fromBin.toUpperCase() === transfer.toBin.toUpperCase()) return res.status(400).json({ success: false, message: `Source and destination bin cannot be same for ${transfer.partNumber}` });
    }

    const history = await transferPartsAtomically({
      dealerCode, auditId, transfers,
      transferType: fullBinTransfer ? 'bulk' : transfers.length > 1 ? 'multiple' : 'single',
      transferRequestId: clean(req.body.transferRequestId), newDestinationBin, singleBinTransfer, req
    });
    publishTransferRefresh(req, dealerCode, auditId);
    return res.json({ success: true, message: 'Bin transfer completed', transferredCount: history.length, history });
  } catch (error) {
    return res.status(error.status || 400).json({ success: false, message: error.message });
  }
});

router.get('/history', auth.requireAuth, async (req, res) => {
  try {
    const filter = {};
    const dealerCode = upper(req.query.dealerCode);
    if (dealerCode) filter.dealerCode = dealerCode;
    const sourceBin = clean(req.query.sourceBin || req.query.fromBin);
    const destinationBin = clean(req.query.destinationBin || req.query.toBin);
    const partNumber = normalizePart(req.query.partNumber);
    const transferType = clean(req.query.transferType);
    if (sourceBin) filter.fromBin = binRegex(sourceBin);
    if (destinationBin) filter.toBin = binRegex(destinationBin);
    if (partNumber) filter.partNumber = partNumber;
    if (transferType) filter.transferType = transferType;
    if (req.query.dateFrom || req.query.dateTo) {
      filter.transferredAt = {};
      if (req.query.dateFrom) filter.transferredAt.$gte = new Date(`${req.query.dateFrom}T00:00:00.000Z`);
      if (req.query.dateTo) filter.transferredAt.$lte = new Date(`${req.query.dateTo}T23:59:59.999Z`);
    }
    const history = await BinTransferHistory.find(filter).sort({ transferredAt: -1 }).limit(300).lean();
    if (req.query.format === 'excel') {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Bin Transfer History');
      sheet.columns = [
        { header: 'Date', key: 'transferredAt', width: 22 },
        { header: 'Dealer', key: 'dealerCode', width: 14 },
        { header: 'Source Bin', key: 'fromBin', width: 14 },
        { header: 'Destination Bin', key: 'toBin', width: 18 },
        { header: 'Part Number', key: 'partNumber', width: 20 },
        { header: 'Part Description', key: 'partDescription', width: 32 },
        { header: 'Qty', key: 'qty', width: 10 },
        { header: 'Transfer Type', key: 'transferType', width: 16 },
        { header: 'User', key: 'transferredBy', width: 18 }
      ];
      history.forEach((row) => sheet.addRow({
        ...row,
        transferredAt: formatIstDateTime(row.transferredAt)
      }));
      sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153A5B' } };
      const buffer = await workbook.xlsx.writeBuffer();
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="Daksh_Bin_Transfer_History.xlsx"');
      return res.send(Buffer.from(buffer));
    }
    return res.json({ success: true, history });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/single', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = upper(req.body.dealerCode);
    const auditId = await resolveTransferAuditId(dealerCode, req.body.auditId);
    const history = await transferPartsAtomically({
      dealerCode, auditId,
      transfers: [{ fromBin: clean(req.body.sourceBin || req.body.fromBin), toBin: clean(req.body.destinationBin || req.body.toBin), partNumber: req.body.partNumber, qty: req.body.qty }],
      transferType: 'single', transferRequestId: clean(req.body.transferRequestId), req
    });
    publishTransferRefresh(req, dealerCode, auditId);
    return res.json({ success: true, message: 'Bin transfer completed', history: history[0] });
  } catch (error) {
    return res.status(error.status || 400).json({ success: false, message: error.message });
  }
});

router.post('/multiple', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = upper(req.body.dealerCode);
    const auditId = await resolveTransferAuditId(dealerCode, req.body.auditId);
    const fromBin = clean(req.body.sourceBin || req.body.fromBin);
    const toBin = clean(req.body.destinationBin || req.body.toBin);
    const parts = Array.isArray(req.body.parts) ? req.body.parts : [];
    if (!parts.length) return res.status(400).json({ success: false, message: 'Select at least one part' });
    const history = await transferPartsAtomically({
      dealerCode, auditId,
      transfers: parts.map((part) => ({
        fromBin: clean(part.sourceBin || part.fromBin || part.currentBin || fromBin),
        toBin: clean(part.destinationBin || part.toBin || toBin),
        partNumber: part.partNumber || part,
        qty: part.qty ?? part.availableQty ?? 1
      })),
      transferType: 'multiple', transferRequestId: clean(req.body.transferRequestId), req
    });
    publishTransferRefresh(req, dealerCode, auditId);
    return res.json({ success: true, message: 'Selected parts transferred', transferredCount: history.length, history });
  } catch (error) {
    return res.status(error.status || 400).json({ success: false, message: error.message });
  }
});

router.post('/bulk', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = upper(req.body.dealerCode);
    const auditId = await resolveTransferAuditId(dealerCode, req.body.auditId);
    const fromBin = clean(req.body.sourceBin || req.body.fromBin);
    const toBin = clean(req.body.destinationBin || req.body.toBin);
    const parts = await groupedParts(dealerCode, fromBin, auditId);
    if (!parts.length) return res.status(400).json({ success: false, message: 'No scanned parts found in selected From Bin' });
    const history = await transferPartsAtomically({
      dealerCode, auditId,
      transfers: parts.map((part) => ({ fromBin, toBin, partNumber: part.partNumber, qty: part.availableQty })),
      transferType: 'bulk', transferRequestId: clean(req.body.transferRequestId), req
    });
    publishTransferRefresh(req, dealerCode, auditId);
    return res.json({ success: true, message: 'Full bin transferred', transferredCount: history.length, history });
  } catch (error) {
    return res.status(error.status || 400).json({ success: false, message: error.message });
  }
});

module.exports = router;
