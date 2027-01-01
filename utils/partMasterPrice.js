const MasterCatalogue = require('../models/MasterCatalogue');
const MasterPart = require('../models/MasterPart');
const { cleanText, normalizePartNumber, numberValue } = require('./normalize');
const { applyProductGroup } = require('./productGroupClassifier');
const { resolveCategoryFromMaster } = require('./categoryResolver');

const MASTER_PRICE_SOURCE = 'PART_MASTER_MRP_DLC';
const MISSING_PART_MASTER_PRICE_MESSAGE = 'MRP/DLC missing in Part Master. Please update Part Master first.';

function upper(value) {
  return cleanText(value).toUpperCase();
}

function normalizeDealerCode(value) {
  const text = cleanText(value);
  const paren = text.match(/\(([^()]+)\)\s*$/);
  return upper(paren ? paren[1] : text);
}

function partLookup(partNumber) {
  const part = normalizePartNumber(partNumber);
  if (!part) return { _id: '__NO_PART__' };
  return {
    $or: [
      { normalizedPartNumber: part },
      { partNumber: part }
    ]
  };
}

function legacyPartLookup(partNumber) {
  const part = normalizePartNumber(partNumber);
  const flexiblePattern = Array.from(part, (character) =>
    character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  ).join('[\\s-]*');
  const flexiblePart = new RegExp(`^\\s*${flexiblePattern}\\s*$`, 'i');
  return {
    $or: [
      { normalizedPartNumber: flexiblePart },
      { partNumber: flexiblePart },
      { partNo: flexiblePart },
      { part: flexiblePart }
    ]
  };
}

function partListLookup(partNumbers = []) {
  const parts = Array.from(new Set(partNumbers.map(normalizePartNumber).filter(Boolean)));
  if (!parts.length) return { _id: '__NO_PARTS__' };
  return {
    $or: [
      { normalizedPartNumber: { $in: parts } },
      { partNumber: { $in: parts } }
    ]
  };
}

function dealerScopedPartLookup(lookup, dealerCode = '') {
  const dealer = normalizeDealerCode(dealerCode);
  const scope = dealer && dealer !== 'ALL'
    ? { $or: [{ dealerCode: dealer }, { dealerCode: null }, { dealerCode: '' }, { dealerCode: 'ALL' }] }
    : { $or: [{ dealerCode: null }, { dealerCode: '' }, { dealerCode: 'ALL' }] };
  return { $and: [lookup, scope] };
}

function legacyPartListLookup(partNumbers = []) {
  const parts = Array.from(new Set(partNumbers.map(normalizePartNumber).filter(Boolean)));
  const flexible = parts.map(part => Array.from(part, character => character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s*\\-]*'));
  const legacyPattern = new RegExp(`^\\s*(?:${flexible.join('|')})\\s*$`, 'i');
  return parts.length ? {
    $or: [
      { partNo: { $in: parts } },
      { part: { $in: parts } },
      { normalizedPartNumber: legacyPattern }, { partNumber: legacyPattern },
      { partNo: legacyPattern }, { part: legacyPattern }
    ]
  } : { _id: '__NO_PARTS__' };
}

function dateMs(value) {
  if (!value) return 0;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}

function recordTimestamp(record = {}) {
  return Math.max(
    dateMs(record.uploadedAt),
    dateMs(record.updatedAt),
    dateMs(record.createdAt)
  );
}

function sourceRank(record = {}) {
  if (record.source === 'MASTER_CATALOGUE') return 30;
  if (record.dealerMatched) return 20;
  if (record.source === 'MASTER_PART') return 10;
  return 0;
}

function latestSort(left = {}, right = {}) {
  return recordTimestamp(right) - recordTimestamp(left)
    || sourceRank(right) - sourceRank(left)
    || Number(Boolean(right.dealerMatched)) - Number(Boolean(left.dealerMatched))
    || String(right.partNumber || '').localeCompare(String(left.partNumber || ''));
}

function isActivePartMasterRecord(record = {}) {
  if (record.activeStatus === false) return false;
  const flag = upper(record.activeFlag);
  return !['N', 'NO', 'FALSE', '0', 'INACTIVE', 'DISABLED', 'ARCHIVED'].includes(flag);
}

function activePartMasterRecords(records = []) {
  return (Array.isArray(records) ? records : []).filter(isActivePartMasterRecord);
}

function priceTextValue(record = {}, keys = []) {
  const records = Array.isArray(record) ? record : [record];
  for (const row of records) {
    for (const key of keys) {
      const value = cleanText(row && row[key]);
      if (!value) continue;
      const normalized = value.replace(/\s+/g, ' ').trim();
      if (!normalized) continue;
      if (/^(0+|N\/?A|NA|NONE|UNKNOWN|UNCATEGORIZED|null)$/i.test(normalized)) continue;
      return normalized;
    }
  }
  return '';
}

function firstPositiveNumber(records = [], keys = []) {
  for (const record of records) {
    for (const key of keys) {
      const value = numberValue(record[key], 0);
      if (value > 0) return value;
    }
  }
  return 0;
}

function mergePriceRecordCandidates(records = [], dealerCode = '') {
  const candidates = records
    .map((item) => item && item.normalized ? item.normalized : asPriceRecord(item.record, item.source, dealerCode))
    .filter(Boolean)
    .sort(latestSort);
  const primary = candidates[0] || null;
  if (!primary) return null;
  const merged = { ...primary };
  const description = priceTextValue(primary, ['description', 'partDescription', 'partName'])
    || priceTextValue(candidates, ['description', 'partDescription', 'partName']);
  const category = priceTextValue(primary, ['category', 'productCategory']) || priceTextValue(candidates, ['category', 'productCategory']);
  const productGroup = priceTextValue(primary, ['productGroup']) || priceTextValue(candidates, ['productGroup']);
  const partSubGroup = priceTextValue(primary, ['partSubGroup', 'productSubGroup']) || priceTextValue(candidates, ['partSubGroup', 'productSubGroup']);
  const productSubGroup = priceTextValue(primary, ['productSubGroup', 'partSubGroup']) || priceTextValue(candidates, ['productSubGroup', 'partSubGroup']);
  const model = priceTextValue(primary, ['model']) || priceTextValue(candidates, ['model']);
  const year = priceTextValue(primary, ['year', 'manufacturingYear']) || priceTextValue(candidates, ['year', 'manufacturingYear']);
  const manufacturingYear = priceTextValue(primary, ['manufacturingYear', 'year']) || priceTextValue(candidates, ['manufacturingYear', 'year']);
  const mrp = firstPositiveNumber([primary].concat(candidates), ['mrp', 'currentCatalogueMRP', 'currentCatalogueMrp', 'rate', 'price']);
  const dlc = firstPositiveNumber([primary].concat(candidates), ['dlc', 'dlp']);
  const mrpRecord = candidates.find(row => firstPositiveNumber([row], ['mrp', 'currentCatalogueMRP', 'currentCatalogueMrp', 'rate', 'price']) > 0);
  const dlcRecord = candidates.find(row => firstPositiveNumber([row], ['dlc', 'dlp']) > 0);
  const sourcePriceDate = row => row?.masterRecord?.effectiveFrom || row?.uploadedAt || row?.updatedAt || null;
  merged.mrpPriceDate = sourcePriceDate(mrpRecord);
  merged.dlcPriceDate = sourcePriceDate(dlcRecord);
  if (description) {
    merged.description = description;
    merged.partDescription = description;
    merged.partName = description;
  }
  if (category && !/^UNCATEGORIZED$/i.test(category)) {
    merged.category = category;
    merged.productCategory = category;
  }
  if (productGroup) merged.productGroup = productGroup;
  if (partSubGroup) merged.partSubGroup = partSubGroup;
  if (productSubGroup) merged.productSubGroup = productSubGroup;
  if (model) merged.model = model;
  if (year) merged.year = year;
  if (manufacturingYear) merged.manufacturingYear = manufacturingYear;
  if (mrp > 0) {
    merged.mrp = mrp;
    merged.currentCatalogueMRP = mrp;
    merged.displayMRP = mrp;
    merged.valuationMRP = mrp;
    merged.finalMRP = mrp;
    merged.defaultMRP = mrp;
  }
  if (dlc > 0) {
    merged.dlc = dlc;
    merged.currentCatalogueDLC = dlc;
  }
  merged.dealerMatched = candidates.some((item) => item.dealerMatched) || merged.dealerMatched;
  const { masterRecord: primaryMasterRecord, sourceRecord: primarySourceRecord, ...mergedFields } = merged;
  merged.masterRecord = {
    ...(primaryMasterRecord || {}),
    ...mergedFields
  };
  merged.sourceRecord = primarySourceRecord || null;
  merged.masterFound = true;
  merged.masterMatch = true;
  merged.isMasterMatched = true;
  return merged;
}

function asPriceRecord(record = {}, source = 'MASTER_PART', dealerCode = '') {
  if (!record) return null;
  const partNumber = normalizePartNumber(record.normalizedPartNumber || record.partNumber || record.partNo || record.part || '');
  if (!partNumber) return null;
  const description = upper(record.partDescription || record.partName || record.description || '');
  const category = resolveCategoryFromMaster(record);
  const grouping = applyProductGroup({ ...record, partDescription: description, productCategory: category }, { force: false });
  const normalizedDealer = normalizeDealerCode(dealerCode);
  const rowDealer = normalizeDealerCode(record.dealerCode || '');
  const mrp = numberValue(
    record.mrp !== undefined ? record.mrp
      : record.currentCatalogueMRP !== undefined ? record.currentCatalogueMRP
        : record.currentCatalogueMrp !== undefined ? record.currentCatalogueMrp
          : record.rate !== undefined ? record.rate
            : record.price,
    0
  );
  const dlc = numberValue(
    record.dlc !== undefined ? record.dlc
      : record.dlp !== undefined ? record.dlp
        : record.currentCatalogueDLC !== undefined ? record.currentCatalogueDLC
          : record.currentCatalogueDlc !== undefined ? record.currentCatalogueDlc
            : record.catalogueDLC !== undefined ? record.catalogueDLC
              : record.catalogueDlc !== undefined ? record.catalogueDlc
                : record.landedCost !== undefined ? record.landedCost
                  : record.dealerLandedCost !== undefined ? record.dealerLandedCost
                    : record.costPrice !== undefined ? record.costPrice
                      : record.purchasePrice,
    0
  );
  const moq = numberValue(record.moq, 0);
  const payload = {
    source,
    pricingSource: source === 'MASTER_CATALOGUE' ? 'Master Catalogue' : 'Part Master',
    sourceRecord: record,
    masterRecord: null,
    dealerMatched: Boolean(normalizedDealer && rowDealer && normalizedDealer === rowDealer),
    part: partNumber,
    partNo: partNumber,
    partNumber,
    normalizedPartNumber: partNumber,
    description,
    partDescription: description,
    partName: description,
    category,
    productCategory: category,
    model: upper(record.model || ''),
    year: upper(record.year || record.manufacturingYear || ''),
    manufacturingYear: upper(record.manufacturingYear || record.year || ''),
    productGroup: upper(record.productGroup || grouping.productGroup || ''),
    partSubGroup: upper(record.partSubGroup || record.productSubGroup || grouping.partSubGroup || ''),
    productSubGroup: upper(record.productSubGroup || record.partSubGroup || grouping.partSubGroup || ''),
    productType: upper(record.productType || ''),
    superceededBy: upper(record.superceededBy || ''),
    partGroup: upper(record.partGroup || ''),
    gstCategory: upper(record.gstCategory || ''),
    bin: upper(record.bin || record.binLocation || ''),
    binLocation: upper(record.binLocation || record.bin || ''),
    dealerCode: rowDealer,
    activeStatus: record.activeStatus !== false,
    uploadedAt: record.uploadedAt || null,
    updatedAt: record.updatedAt || null,
    createdAt: record.createdAt || null,
    mrp,
    dlc,
    moq,
    hasValidMrp: mrp > 0,
    hasValidDlc: dlc > 0,
    missingMrp: !(mrp > 0),
    missingDlc: !(dlc > 0),
    masterFound: true,
    masterMatch: true,
    isMasterMatched: true
  };
  payload.masterRecord = {
    ...record,
    source,
    part: partNumber,
    partNo: partNumber,
    partNumber,
    normalizedPartNumber: partNumber,
    partName: description || record.partName || record.partDescription || '',
    partDescription: description || record.partDescription || record.partName || '',
    category,
    productCategory: category,
    productGroup: payload.productGroup,
    partSubGroup: payload.partSubGroup,
    productSubGroup: payload.productSubGroup,
    model: payload.model,
    year: payload.year,
    manufacturingYear: payload.manufacturingYear,
    mrp,
    dlc,
    moq,
    masterFound: true,
    masterMatch: true,
    isMasterMatched: true
  };
  return payload;
}

function pickBestPriceRecord(records = [], dealerCode = '') {
  const candidates = records
    .map((item) => item.normalized || asPriceRecord(item.record, item.source, dealerCode))
    .filter(Boolean)
    .sort(latestSort);
  return candidates[0] || null;
}

async function getPriceFromPartMaster(partNumber, dealerCode = '', options = {}) {
  const part = normalizePartNumber(partNumber);
  if (!part) return null;
  const lookup = dealerScopedPartLookup(partLookup(part), dealerCode);
  let [catalogueRows, masterRows] = await Promise.all([
    MasterCatalogue.find(lookup).sort({ uploadedAt: -1, updatedAt: -1, createdAt: -1 }).limit(25).lean(),
    MasterPart.find(lookup).sort({ uploadedAt: -1, updatedAt: -1, createdAt: -1 }).limit(25).lean()
  ]);
  catalogueRows = activePartMasterRecords(catalogueRows);
  masterRows = activePartMasterRecords(masterRows);
  const hasMatch = catalogueRows.length > 0 || masterRows.length > 0;
  if (!hasMatch && options.exact !== true) {
    [catalogueRows, masterRows] = await Promise.all([
      MasterCatalogue.find(dealerScopedPartLookup(legacyPartLookup(part), dealerCode)).sort({ uploadedAt: -1, updatedAt: -1, createdAt: -1 }).limit(25).lean(),
      MasterPart.find(dealerScopedPartLookup(legacyPartLookup(part), dealerCode)).sort({ uploadedAt: -1, updatedAt: -1, createdAt: -1 }).limit(25).lean()
    ]);
    catalogueRows = activePartMasterRecords(catalogueRows);
    masterRows = activePartMasterRecords(masterRows);
  }
  return mergePriceRecordCandidates(
    catalogueRows.map((record) => ({ source: 'MASTER_CATALOGUE', record }))
      .concat(masterRows.map((record) => ({ source: 'MASTER_PART', record }))),
    dealerCode
  );
}

async function getPricesFromPartMaster(partNumbers = [], dealerCode = '', options = {}) {
  const parts = Array.from(new Set(partNumbers.map(normalizePartNumber).filter(Boolean)));
  const map = new Map();
  if (!parts.length) return map;
  const lookup = dealerScopedPartLookup(partListLookup(parts), dealerCode);
  let [catalogueRows, masterRows] = await Promise.all([
    MasterCatalogue.find(lookup).sort({ uploadedAt: -1, updatedAt: -1, createdAt: -1 }).lean(),
    MasterPart.find(lookup).sort({ uploadedAt: -1, updatedAt: -1, createdAt: -1 }).lean()
  ]);
  catalogueRows = activePartMasterRecords(catalogueRows);
  masterRows = activePartMasterRecords(masterRows);
  const foundParts = new Set([...catalogueRows, ...masterRows]
    .map((row) => normalizePartNumber(row.normalizedPartNumber || row.partNumber || ''))
    .filter(Boolean));
  const legacyParts = options.exact === true ? [] : parts.filter((part) => !foundParts.has(part));
  if (legacyParts.length) {
    const [legacyCatalogueRows, legacyMasterRows] = await Promise.all([
      MasterCatalogue.find(dealerScopedPartLookup(legacyPartListLookup(legacyParts), dealerCode)).sort({ uploadedAt: -1, updatedAt: -1, createdAt: -1 }).lean(),
      MasterPart.find(dealerScopedPartLookup(legacyPartListLookup(legacyParts), dealerCode)).sort({ uploadedAt: -1, updatedAt: -1, createdAt: -1 }).lean()
    ]);
    catalogueRows = catalogueRows.concat(activePartMasterRecords(legacyCatalogueRows));
    masterRows = masterRows.concat(activePartMasterRecords(legacyMasterRows));
  }
  const byPart = new Map();
  [...catalogueRows.map((record) => ({ source: 'MASTER_CATALOGUE', record })), ...masterRows.map((record) => ({ source: 'MASTER_PART', record }))].forEach((entry) => {
    const normalized = asPriceRecord(entry.record, entry.source, dealerCode);
    if (!normalized) return;
    const list = byPart.get(normalized.partNumber) || [];
    list.push({ normalized });
    byPart.set(normalized.partNumber, list);
  });
  parts.forEach((part) => {
    const picked = mergePriceRecordCandidates(byPart.get(part) || [], dealerCode);
    if (picked) map.set(part, picked);
  });
  return map;
}

function priceFromPartMasterRecord(record = {}, dealerCode = '') {
  if (!record) return null;
  const source = record.source === 'MASTER_CATALOGUE' ? 'MASTER_CATALOGUE' : 'MASTER_PART';
  return asPriceRecord(record, source, dealerCode);
}

function masterPriceScanFields(price = null, quantity = 0) {
  const qty = numberValue(quantity, 0);
  const mrp = numberValue(price && price.mrp, 0);
  const dlc = numberValue(price && price.dlc, 0);
  const hasCompletePrice = mrp > 0 && dlc > 0;
  return {
    mrp,
    scanMRP: 0,
    manualMRP: 0,
    valuationMRP: mrp,
    valuationSource: hasCompletePrice ? MASTER_PRICE_SOURCE : 'PART_MASTER_PRICE_MISSING',
    finalInventoryValue: Math.round(qty * mrp * 100) / 100,
    finalMRP: mrp,
    defaultMRP: mrp,
    currentCatalogueMRP: mrp,
    currentCatalogueDLC: dlc,
    dlc,
    mrpStatus: mrp > 0 && dlc > 0 ? 'AVAILABLE' : 'PENDING',
    mrpPendingUpdatedAt: null,
    priceHistoryId: '',
    pricePeriodFrom: null,
    pricePeriodTo: null,
    pricePeriodMatched: false,
    pricePeriodStatus: 'PART_MASTER_CURRENT'
  };
}

function scanWithPartMasterPrice(scan = {}, price = null) {
  const quantity = numberValue(scan.qty !== undefined ? scan.qty : scan.quantity, 0);
  const normalizedPrice = price && price.masterFound !== undefined
    ? price
    : priceFromPartMasterRecord(price);
  if (!normalizedPrice) {
    return {
      ...scan,
      ...masterPriceScanFields(null, quantity),
      masterFound: false,
      masterMatch: false,
      isMasterMatched: false
    };
  }
  price = normalizedPrice;
  const fields = masterPriceScanFields(price, quantity);
  return {
    ...scan,
    part: price.partNumber,
    partNo: price.partNumber,
    partNumber: price.partNumber,
    normalizedPartNumber: price.partNumber,
    partName: price.description,
    partDescription: price.description,
    description: price.description,
    category: price.category,
    productCategory: price.category,
    model: price.model,
    year: price.year,
    manufacturingYear: price.manufacturingYear,
    productGroup: price.productGroup,
    partSubGroup: price.partSubGroup,
    productSubGroup: price.productSubGroup,
    ...fields,
    masterFound: true,
    masterMatch: true,
    isMasterMatched: true
  };
}

// Read saved audit records without replacing their price snapshot with today's
// catalogue. This helper must never be used to validate incoming scan prices.
function savedAuditPrice(record = null, master = null) {
  if (!record) return null;
  const savedMrp = numberValue(record.currentCatalogueMRP ?? record.valuationMRP ?? record.finalMRP ?? record.mrp, 0);
  const savedDlc = numberValue(record.currentCatalogueDLC ?? record.dlc ?? record.dlp, 0);
  const currentPrice = master ? priceFromPartMasterRecord(master) : null;
  if (!(savedMrp > 0) && !(savedDlc > 0) && !currentPrice) return null;
  const mrp = savedMrp > 0 ? savedMrp : numberValue(currentPrice && currentPrice.mrp, 0);
  const dlc = savedDlc > 0 ? savedDlc : numberValue(currentPrice && currentPrice.dlc, 0);
  const metadata = master || record;
  const price = priceFromPartMasterRecord({
    ...metadata,
    partNumber: record.normalizedPartNumber || record.partNumber || record.partNo || record.part || metadata.partNumber,
    dealerCode: record.dealerCode || metadata.dealerCode,
    mrp,
    dlc
  });
  const snapshotDate = record.pricePeriodFrom || record.uploadedAt || record.timestamp || null;
  const masterPriceDate = currentPrice?.masterRecord?.effectiveFrom || currentPrice?.uploadedAt || currentPrice?.updatedAt || null;
  return price ? { ...price, priceSnapshot: savedMrp > 0 || savedDlc > 0,
    mrpResolution: savedMrp > 0 ? 'SAVED_AUDIT_PRICE' : 'PART_MASTER_FALLBACK',
    dlcResolution: savedDlc > 0 ? 'SAVED_AUDIT_PRICE' : 'PART_MASTER_FALLBACK',
    priceSnapshotDate: snapshotDate,
    mrpPriceDate: savedMrp > 0 ? snapshotDate : (currentPrice?.masterRecord?.mrpPriceDate || masterPriceDate),
    dlcPriceDate: savedDlc > 0 ? snapshotDate : (currentPrice?.masterRecord?.dlcPriceDate || masterPriceDate),
    valuationDate: savedMrp > 0 && savedDlc > 0 ? snapshotDate : null } : null;
}

function auditPartPrice(scans = [], stock = null, master = null) {
  // Audit reports are valued against the current part master so a master-price
  // update is reflected the next time the report is generated. Keep the saved
  // scan/stock snapshot as a fallback when no current master match exists.
  const currentMasterPrice = master ? priceFromPartMasterRecord(master) : null;
  const stockRecord = stock && (stock.normalizedPartNumber || stock.partNumber || stock.partNo || stock.part) ? stock : null;
  const record = stockRecord || scans[0] || null;
  if (currentMasterPrice && (numberValue(currentMasterPrice.mrp, 0) > 0 || numberValue(currentMasterPrice.dlc, 0) > 0)) {
    const savedPrice = record ? savedAuditPrice(record, null) : null;
    return priceFromPartMasterRecord({
      ...master,
      partNumber: record?.normalizedPartNumber || record?.partNumber || record?.partNo || record?.part || master.partNumber,
      dealerCode: record?.dealerCode || master.dealerCode,
      mrp: numberValue(currentMasterPrice.mrp, 0) > 0 ? currentMasterPrice.mrp : numberValue(savedPrice?.mrp, 0),
      dlc: numberValue(currentMasterPrice.dlc, 0) > 0 ? currentMasterPrice.dlc : numberValue(savedPrice?.dlc, 0)
    });
  }
  return record ? savedAuditPrice(record, master) : master;
}

function scanWithSavedAuditPrice(scan = {}, master = null) {
  const price = savedAuditPrice(scan, master);
  const fields = masterPriceScanFields(price, numberValue(scan.qty ?? scan.quantity, 0));
  return {
    ...scanWithPartMasterPrice(scan, master || price),
    ...fields,
    scanMRP: numberValue(scan.scanMRP, 0),
    manualMRP: numberValue(scan.manualMRP, 0),
    displayMRP: fields.mrp,
    masterFound: Boolean(master || scan.masterFound || scan.masterMatch || scan.isMasterMatched),
    masterMatch: Boolean(master || scan.masterFound || scan.masterMatch || scan.isMasterMatched),
    isMasterMatched: Boolean(master || scan.masterFound || scan.masterMatch || scan.isMasterMatched)
  };
}

function masterPriceMissing(price = null) {
  return !price || !(numberValue(price.mrp, 0) > 0) || !(numberValue(price.dlc, 0) > 0);
}

function masterPriceError(partNumber = '') {
  const error = new Error(MISSING_PART_MASTER_PRICE_MESSAGE);
  error.statusCode = 400;
  error.code = 'PART_MASTER_PRICE_MISSING';
  error.partNumber = normalizePartNumber(partNumber);
  return error;
}

function requirePartMasterPrice(price = null, partNumber = '') {
  if (masterPriceMissing(price)) throw masterPriceError(partNumber);
  return price;
}

module.exports = {
  MASTER_PRICE_SOURCE,
  MISSING_PART_MASTER_PRICE_MESSAGE,
  asPriceRecord,
  getPriceFromPartMaster,
  getPricesFromPartMaster,
  isActivePartMasterRecord,
  masterPriceError,
  masterPriceMissing,
  masterPriceScanFields,
  dealerScopedPartLookup,
  legacyPartLookup,
  partListLookup,
  partLookup,
  pickBestPriceRecord,
  mergePriceRecordCandidates,
  priceFromPartMasterRecord,
  requirePartMasterPrice,
  scanWithPartMasterPrice,
  savedAuditPrice,
  auditPartPrice,
  scanWithSavedAuditPrice
};
