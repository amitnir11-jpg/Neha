const { stockMovementQuantity } = require('../utils/stockQuantity');
const express = require('express');
const { createHash } = require('crypto');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');
const { performance } = require('perf_hooks');
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const { jsPDF } = require('jspdf');
const autoTableModule = require('jspdf-autotable');
const Inventory = require('../models/Inventory');
const MasterPart = require('../models/MasterPart');
const MasterCatalogue = require('../models/MasterCatalogue');
const DealerStock = require('../models/DealerStock');
const Dealer = require('../models/Dealer');
const Audit = require('../models/Audit');
const AuditCountEvent = require('../models/AuditCountEvent');
const ScanAuditLog = require('../models/ScanAuditLog');
const User = require('../models/User');
const Device = require('../models/Device');
const auth = require('./auth');
const inventoryRoute = require('./inventory');
const reconciliationRoute = require('./reconciliation');
const { firstNonZeroNumber, firstPositiveNumber, normalizePartNumber: normalizePartNo, cleanText: normalizedCleanText, numberValue } = require('../utils/normalize');
const { cataloguePayload } = require('../utils/catalogue');
const { formatDateLikeFields, formatIstDateTime, isDateLikeKey } = require('../utils/time');
const { auditStockStatus, calculateInventoryValue, decorateScanValue, scanValueRow, validateReportValueSource, summarizeHistoricalInwardLedger } = require('../utils/inventoryValueEngine');
const { getActiveAudit } = require('../utils/audit');
const { resolveCurrentAudit } = require('../services/InventoryCalculationService');
const { uniqueReportScans } = require('../utils/reportScanIdentity');
const { summarizeAuditCounts, movementAfterCount, PRICE_POLICY } = require('../services/AuditCountService');
const { applyMovementCountRules, reportTotals, signedScanQuantity } = require('../utils/reportTotals');
const { fittedPhysicalMovement, fittedStatus, fittedWorkshopQuantity } = require('../utils/fittedStock');
const { applyCacheHeaders, getCachedReport, getCachedResponse } = require('../utils/reportCache');
const { Prisma, prisma, markDatabaseUnavailable } = require('../services/prisma');
const { isDatabaseConnectionError, DATABASE_UNAVAILABLE_MESSAGE } = require('../utils/databaseErrors');
const stockValuationModule = require('../utils/stockValuation');
const { reconcileDlcTotals, calculateStockValuation } = stockValuationModule;
const stockValuationTotals = typeof stockValuationModule.stockValuationTotals === 'function'
  ? stockValuationModule.stockValuationTotals
  : function stockValuationTotals(rows = []) {
      const toNumber = (value) => {
        const parsed = Number(String(value === undefined || value === null ? 0 : value).replace(/,/g, '').trim());
        return Number.isFinite(parsed) ? parsed : 0;
      };
      const totals = (Array.isArray(rows) ? rows : []).reduce((summary, row = {}) => {
        summary.actualDlcTotal += toNumber(row.actualStockValue ?? row.physicalValueOnDlc);
        summary.dmsDlcTotal += toNumber(row.dmsStockValue ?? row.systemValueOnDlc ?? row.systemDlcValue ?? row.stockValueDlc ?? row.stockValue);
        summary.varianceDlcTotal += toNumber(row.varianceStockValue ?? row.varianceOnDlc ?? row.differenceDlcValue);
        summary.actualMrpTotal += toNumber(row.actualMrpValue ?? row.physicalValueOnMrp);
        summary.dmsMrpTotal += toNumber(row.dmsMrpValue ?? row.systemValueOnMrp);
        summary.varianceMrpTotal += toNumber(row.varianceMrpValue ?? row.varianceOnMrp ?? row.differenceMrpValue);
        return summary;
      }, {
        actualDlcTotal: 0,
        dmsDlcTotal: 0,
        varianceDlcTotal: 0,
        actualMrpTotal: 0,
        dmsMrpTotal: 0,
        varianceMrpTotal: 0
      });
      return Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, Math.round(Number(value || 0) * 100) / 100]));
    };
const { resolvePartPricing } = require('../utils/partPricing');
const { summarizeAuditValuation } = require('../utils/auditValuation');
const { aggregateDealerStockRows } = require('../utils/dmsStockAggregation');
const categoryResolver = require('../utils/categoryResolver');
const canonicalizePartCategory = typeof categoryResolver.canonicalizePartCategory === 'function'
  ? categoryResolver.canonicalizePartCategory
  : (value, options = {}) => {
      const text = normalizedCleanText(value).replace(/\s+/g, ' ').trim();
      return text || options.uncategorized || 'Uncategorized';
    };
const resolveCategoryFromMaster = typeof categoryResolver.resolveCategoryFromMaster === 'function'
  ? categoryResolver.resolveCategoryFromMaster
  : (master = {}, options = {}) => canonicalizePartCategory(master.productCategory || master.category || master.partCategory || master.categories || '', options);
const categoryCountMap = typeof categoryResolver.categoryCountMap === 'function'
  ? categoryResolver.categoryCountMap
  : (rows = [], key = 'productCategory', options = {}) => {
      const counts = new Map();
      (Array.isArray(rows) ? rows : []).forEach((row) => {
        const label = canonicalizePartCategory(row && row[key], options);
        counts.set(label, (counts.get(label) || 0) + 1);
      });
      return counts;
    };
const {
  getPricesFromPartMaster,
  auditPartPrice,
  savedAuditPrice,
  scanWithSavedAuditPrice
} = require('../utils/partMasterPrice');

const router = express.Router();
const autoTable = autoTableModule.default || autoTableModule;
const DAKSH_REPORT_LOGO_PNG = path.resolve(__dirname, '..', 'public', 'brand', 'logo-report.png');
let DAKSH_REPORT_LOGO_BUFFER = null;
try {
  DAKSH_REPORT_LOGO_BUFFER = fs.readFileSync(DAKSH_REPORT_LOGO_PNG);
} catch (error) {
  DAKSH_REPORT_LOGO_BUFFER = null;
}
const workbookLogoIds = new WeakMap();

function getDakshReportLogoId(workbook) {
  if (!workbook || typeof workbook.addImage !== 'function' || !DAKSH_REPORT_LOGO_BUFFER || !DAKSH_REPORT_LOGO_BUFFER.length) return null;
  if (workbookLogoIds.has(workbook)) return workbookLogoIds.get(workbook);
  try {
    const imageId = workbook.addImage({ buffer: DAKSH_REPORT_LOGO_BUFFER, extension: 'png' });
    workbookLogoIds.set(workbook, imageId);
    return imageId;
  } catch (error) {
    return null;
  }
}
const REPORT_SCAN_SELECT = [
  'uniqueScanId scanId syncKey clientScanId clientSyncKey qrFingerprint rawUpiHash',
  'part partNumber normalizedPartNumber partName partDescription model year manufacturingYear category productCategory productGroup productType partGroup partSubGroup gstCategory superceededBy',
  'qty quantity mrp scanMRP manualMRP valuationMRP valuationSource finalInventoryValue finalMRP defaultMRP currentCatalogueMRP currentCatalogueDLC dlc inwardQuantitySnapshot inwardDlcSnapshot inwardLedgerRecordedAt inwardLedgerTransactionRef',
  'bin binLocation autoDetectedBin binSelectionMode stockDeductedFromBin returnedToBin sourceBin sourceFittedScanId regdNo jobCardNo isFitted fittedQty fittedLocation fittedStatus billedAt returnedAt status type scanType',
  'upiId upiNo dealerCode dealerName auditId rawScan rawScanString rawBarcode rawQR rawUpi',
  'deviceId deviceName userId loginId staffName userName role timestamp scanTime createdAt serverReceivedAt',
  'transactionUserId transactionUserName scanSourceStamp transactionTimestamp transactionDate transactionTime',
  'syncStatus synced isSynced scanStatus isReversed reversedAt source scanMode warnings remarks masterFound masterMatch isMasterMatched',
  'priceHistoryId pricePeriodFrom pricePeriodTo pricePeriodMatched pricePeriodStatus'
].join(' ');
const CATEGORY_ALLOCATION_SCAN_SELECT = [
  'uniqueScanId scanId syncKey clientScanId clientSyncKey qrFingerprint rawUpiHash',
  'normalizedPartNumber partNumber part partDescription partName description',
  'productCategory category productGroup partGroup partSubGroup productSubGroup',
  'model year manufacturingYear',
  'mrp scanMRP manualMRP valuationMRP currentCatalogueMRP defaultMRP dlc currentCatalogueDLC',
  'qty quantity binLocation bin scanType type syncStatus synced isSynced scanStatus status isDuplicate',
  'timestamp scanTime createdAt dealerCode dealerName auditId rawScan rawScanString rawBarcode rawQR rawUpi'
].join(' ');

async function cachedReport(namespace, query, builder) {
  // Cache callbacks receive metadata as their second argument. Report builders
  // use that argument for optional preloaded rows, so pass only the filters.
  const startedAt = Date.now();
  const result = await getCachedReport(namespace, query, (filters) => builder(filters), {
    ignoreKeys: ['page', 'limit', 'format', 'columns', 'fields'],
    tags: query?._cacheUserTag ? [`report-user:${query._cacheUserTag}`] : []
  });
  if (typeof process !== 'undefined' && process.env.REPORT_PERF_LOGS === 'true') console.info('[REPORT_CACHE_PERF]', JSON.stringify({
    namespace,
    cache: result.cacheHit ? 'hit' : 'miss',
    durationMs: Date.now() - startedAt
  }));
  return result.data;
}

async function sendCachedDownload(res, namespace, query, builder, options = {}) {
  const tags = [...[].concat(options.tags || []), ...(query?._cacheUserTag ? [`report-user:${query._cacheUserTag}`] : [])];
  const result = await getCachedResponse(namespace, query, builder, { ...options, tags });
  applyCacheHeaders(res, result);
  if (options.contentType) res.setHeader('Content-Type', options.contentType);
  if (options.contentDisposition) res.setHeader('Content-Disposition', options.contentDisposition);
  const output = result.data;
  return res.send(Buffer.isBuffer(output) ? output : Buffer.from(output));
}

async function resolveReportAuditQuery(query = {}) {
  const resolved = normalizeReportQuery(query);
  // A caller may explicitly request all audits. An omitted audit is resolved
  // to the dealer's active audit so every audit export has one clear scope.
  if (query._includeAllAudits === true || query._includeAllAudits === 'true') {
    resolved.auditId = '';
    return resolved;
  }
  const auditHint = reportQueryValue(query.auditId || query.audit || resolved.auditId || '');
  if (auditHint && auditHint.toLowerCase() !== 'active') {
    resolved.auditId = auditHint;
    return resolved;
  }
  if (!resolved.dealerCode) return resolved;
  const scope = await resolveCurrentAudit(resolved.dealerCode);
  const resolvedAuditId = cleanText(scope.auditId === '__NO_AUDIT_SELECTED__' ? '' : scope.auditId);
  resolved.auditId = resolvedAuditId || '__NO_AUDIT_SELECTED__';
  return resolved;
}

async function cachedBuildReportData(query = {}) {
  return cachedReport('report-data', await resolveReportAuditQuery(query), buildReportData);
}

async function cachedBuildPartwiseInventoryAuditReport(query = {}) {
  return cachedReport('partwise-inventory-audit', await resolveReportAuditQuery(query), buildPartwiseInventoryAuditReport);
}

async function cachedBuildCategoryWiseVarianceSummary(query = {}) {
  return cachedReport('category-wise-variance-summary', await resolveReportAuditQuery(query), buildCategoryWiseVarianceSummary);
}


async function cachedBuildStockSummaryReport(query = {}) {
  return cachedReport('stock-summary', await resolveReportAuditQuery(query), buildStockSummaryReport);
}

function cachedBuildPartsInventoryRefreshRows(query = {}) {
  return cachedReport('parts-inventory-refresh', query, buildPartsInventoryRefreshRows);
}

/**
 * ====================================================================
 * REPORT ROUTE - INVENTORY VALUE CALCULATION COMPLIANCE
 * ====================================================================
 *
 * ALL STOCK REPORTS MUST USE calculateStockValuation(). DLC is the primary
 * valuation basis. MRP values are retained only as separate reference fields.
 *
 *   Actual Stock Value = Actual Quantity x DLC
 *   DMS Stock Value = DMS Quantity x DLC
 *
 * REPORT CONSISTENCY CHECKS:
 *   1. Dashboard total must match Report total
 *   2. All reports use same calculation engine
 *   3. Category, dashboard and variance totals derive from partwise rows
 *   4. Report generation is blocked when DLC totals do not reconcile
 *
 * ====================================================================
 */

const REMOVED_REPORT_COLUMN_KEYS = new Set([
  'lastMovementDate',
  'movementQtyLast30Days',
  'movementQtyLast90Days',
  'movementQtyLast180Days',
  'movementQtyLast365Days',
  'saleQtyLast12Months',
  'salesQtyLast12Months',
  'movementCode',
  'movementCodeA',
  'movementCategory',
  'partMovement',
  'inventoryRiskValue',
  'priceAgeingDays'
]);

const REMOVED_REPORT_HEADER_PATTERN = /last\s+movement|movement\s+qty|sale\s+qty|sales\s+qty|movement\s+code|part\s+movement|price\s+ageing|inventory\s+risk\s+value/i;

function isRemovedReportColumn(column = {}) {
  return REMOVED_REPORT_COLUMN_KEYS.has(String(column.key || '').trim()) || REMOVED_REPORT_HEADER_PATTERN.test(String(column.header || ''));
}

function stripRemovedReportFields(row = {}) {
  const cleanRow = { ...row };
  REMOVED_REPORT_COLUMN_KEYS.forEach((key) => {
    delete cleanRow[key];
  });
  return cleanRow;
}

function money(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

function stockSummaryAmountText(value = 0) {
  if (value === null) return 'PRICE MISSING';
  const amount = Math.round(Math.abs(Number(value || 0)));
  return `₹ ${amount.toLocaleString('en-IN')}`;
}

function stockSummaryAmountTextSigned(value = 0) {
  if (value === null) return 'PRICE MISSING';
  const amount = Math.round(Math.abs(Number(value || 0)));
  return Number(value || 0) < 0 ? `₹ (${amount.toLocaleString('en-IN')})` : `₹ ${amount.toLocaleString('en-IN')}`;
}

function stockSummaryStatus(value = 0) {
  const amount = Number(value || 0);
  if (amount < 0) return 'NET SHORTAGE';
  if (amount > 0) return 'NET EXCESS';
  return 'BALANCED';
}

function stockSummaryRemarks(value = 0) {
  const amount = Math.round(Math.abs(Number(value || 0))).toLocaleString('en-IN');
  if (Number(value || 0) < 0) return `Physical inventory is lower than DMS inventory by ₹ ${amount} after adjusting excess stock.`;
  if (Number(value || 0) > 0) return `Physical inventory is higher than DMS inventory by ₹ ${amount} after adjusting shortage stock.`;
  return 'Physical inventory matches DMS inventory after adjustments.';
}

function rowValueSummary(scans = [], catalogue = {}, priceHistories = []) {
  const summary = calculateInventoryValue(scans);
  const masterMrp = Number(catalogue && (catalogue.mrp || catalogue.currentCatalogueMRP) || 0);
  const totalValue = money(summary.totalQty * masterMrp);
  return {
    currentCatalogueMRP: masterMrp,
    totalQty: summary.totalQty,
    scanUPIMRP: masterMrp > 0 ? masterMrp : '',
    averageScannedMRP: masterMrp,
    minScannedMRP: masterMrp,
    maxScannedMRP: masterMrp,
    totalScanValue: 0,
    totalManualValue: 0,
    finalInventoryValue: totalValue,
    scannedQty: 0,
    manualQty: 0,
    priceChangeCount: masterMrp > 0 ? 1 : 0,
    pricePeriod: masterMrp > 0 ? 'PART MASTER CURRENT' : ''
  };
}

function averageMasterMRP(catalogue = {}, priceHistories = []) {
  const values = [];
  const catalogueMrp = Number(catalogue && (catalogue.mrp || catalogue.currentCatalogueMRP) || 0);
  if (catalogueMrp > 0) values.push(catalogueMrp);
  (Array.isArray(priceHistories) ? priceHistories : []).forEach((row) => {
    const mrp = Number(row && row.mrp || 0);
    if (mrp > 0) values.push(mrp);
  });
  const uniqueValues = Array.from(new Set(values.map((value) => Number(value).toFixed(2)))).map(Number);
  return uniqueValues.length
    ? uniqueValues.reduce((sum, value) => sum + value, 0) / uniqueValues.length
    : 0;
}

function valuationRateForDisplay(summary = {}) {
  return Number(summary.currentCatalogueMRP || summary.averageScannedMRP || summary.minScannedMRP || summary.maxScannedMRP || 0);
}

function masterPriceDateText(price = {}) {
  return formatDate(price && (price.uploadedAt || price.updatedAt || price.createdAt));
}

function latestPriceForReport(priceHistories = [], asOf = new Date()) {
  return latestCurrentPriceFromRows(priceHistories, asOf) || null;
}

function finalMrpForReport(valueSummary = {}, detailSource = {}, priceHistories = [], scans = []) {
  const latestPrice = latestPriceForReport(priceHistories);
  return firstPositiveNumber(
    latestPrice && latestPrice.mrp,
    valueSummary.currentCatalogueMRP,
    detailSource.currentCatalogueMRP,
    detailSource.finalMRP,
    detailSource.valuationMRP,
    detailSource.mrp
  );
}

function latestMrpEffectiveDate(priceHistories = []) {
  const latestPrice = latestPriceForReport(priceHistories);
  return latestPrice ? formatDate(latestPrice.effectiveFrom) : '';
}

function inventoryRiskAction(status = '') {
  if (status === 'MRP Pending') return 'Update MRP';
  if (status === 'Excess') return 'Verify excess physical/fitted quantity';
  if (status === 'Short') return 'Verify shortage against system quantity';
  return 'No action required';
}

function scanUpiMrpDisplay(valueRows = []) {
  const values = Array.from(new Set(
    valueRows
      .filter((row) => row.valuationSource === 'UPI_SCANNED_MRP' && Number(row.valuationMRP || 0) > 0)
      .map((row) => Number(row.valuationMRP || 0).toFixed(2))
  )).sort((a, b) => Number(a) - Number(b));
  if (!values.length) return 0;
  if (values.length === 1) return Number(values[0]);
  return values.join(', ');
}

function pricePeriodText(from, to, status = '') {
  const fromText = formatDate(from);
  const toText = formatDate(to);
  if (fromText || toText) return `${fromText || 'START'} to ${toText || 'CURRENT'}`;
  return cleanText(status).replace(/_/g, ' ');
}

function priceHistoryPeriodDisplay(priceHistories = [], valueRows = []) {
  const histories = Array.isArray(priceHistories) ? priceHistories : [];
  if (!histories.length) return '';
  const scannedMrps = Array.from(new Set(valueRows
    .filter((row) => row.valuationSource === 'UPI_SCANNED_MRP' && Number(row.valuationMRP || 0) > 0)
    .map((row) => Number(row.valuationMRP || 0).toFixed(2))));
  const periods = scannedMrps.map((mrpText) => {
    const mrp = Number(mrpText);
    const match = histories.find((history) => Math.abs(Number(history.mrp || 0) - mrp) <= 0.01);
    return match ? pricePeriodText(match.effectiveFrom, match.effectiveTo, `MRP ${mrpText}`) : '';
  }).filter(Boolean);
  return Array.from(new Set(periods)).join(' ; ');
}

function pricePeriodDisplay(scans = [], priceHistories = [], valueRows = []) {
  const historyPeriod = priceHistoryPeriodDisplay(priceHistories, valueRows);
  if (historyPeriod) return historyPeriod;
  const periods = Array.from(new Set(scans.map((scan) => pricePeriodText(
    scan.pricePeriodFrom,
    scan.pricePeriodTo,
    scan.pricePeriodStatus
  )).filter(Boolean)));
  if (periods.length <= 3) return periods.join(' ; ');
  return `${periods.slice(0, 3).join(' ; ')} ; +${periods.length - 3} more`;
}

function scanSourceValue(scan = {}) {
  const source = String(scan.source || scan.scanSource || '').trim().toLowerCase();
  if (/manual/.test(source)) return 'manual';
  if (/ocr|ai/.test(source)) return 'ocr_label';
  if (/^qr$|qr[_\s-]*scan/.test(source)) return 'qr';
  if (/barcode/.test(source)) return 'barcode';
  if (/scanner/.test(source)) return 'scanner';
  if (/camera|mobile/.test(source)) return 'mobile';
  if (['import', 'api'].includes(source)) return source;
  return '';
}

function scanSourceLabels(scan = {}) {
  const source = scanSourceValue(scan);
  const deviceId = String(scan.deviceId || '').trim().toUpperCase();
  const entryChannel = deviceId.startsWith('MOB-') || ['mobile', 'camera', 'qr', 'ocr_label'].includes(source)
    ? 'Mobile'
    : deviceId.startsWith('WEB-') || ['manual', 'barcode', 'scanner'].includes(source)
      ? 'Web'
      : 'Server';
  const entryMode = source === 'manual'
    ? 'Manual Entry'
    : source === 'ocr_label'
      ? 'OCR Label Scan'
      : ['barcode', 'scanner', 'qr', 'mobile', 'camera'].includes(source)
        ? 'Barcode/QR Scan'
        : 'System/API';
  return { entryMode, entryChannel, scanSourceLabel: `${entryChannel} ${entryMode}` };
}

const CATEGORY_VARIANCE_ACTIONS = [
  'Inventory Addition',
  'Inventory Matched',
  'Inward',
  'Outward',
  'Fitted',
  'Damage'
];

const MASTER_NOT_FOUND_LABEL = 'UNKNOWN PART / MASTER NOT FOUND';
const DEDICATED_REPORT_BUILDERS = new Set([
  'stock-summary',
  'movement_wise_stock_analysis',
  'movement-wise-stock-analysis',
  'category-wise-variance-summary',
  'partwise-inventory-audit',
  'short',
  'excess',
  'damage'
]);

function cleanText(value) {
  return normalizedCleanText(value);
}

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeReportQuery(query = {}) {
  const rawDealerCode = reqSafeValue(query.dealerCode);
  const dealerCode = rawDealerCode.toLowerCase() === 'all' ? '' : inventoryRoute.normalizeDealerCode(rawDealerCode);
  const auditDate = reportQueryValue(query.auditDate || query.auditDateOn || query.selectedAuditDate || '');
  const fromDate = reportQueryValue(query.from || query.fromDate || query.dateFrom || query.auditDateFrom || auditDate);
  const toDate = reportQueryValue(query.to || query.toDate || query.dateTo || query.auditDateTo || auditDate);
  const enriched = {
    ...query,
    dealerCode,
    auditDate,
    from: fromDate,
    to: toDate,
    bin: reportQueryValue(query.bin || query.binLocation || ''),
    partNumber: reportQueryValue(query.partNumber || query.partNo || query.part || ''),
    type: reportQueryValue(query.type || query.scanType || ''),
    category: reportQueryValue(query.category),
    productCategory: reportQueryValue(query.productCategory),
    productGroup: reportQueryValue(query.productGroup),
    partSubGroup: reportQueryValue(query.partSubGroup || query.productSubGroup),
    productSubGroup: reportQueryValue(query.productSubGroup || query.partSubGroup),
    model: reportQueryValue(query.model),
    year: reportQueryValue(query.year || query.manufacturingYear),
    action: reportQueryValue(query.action),
    status: reportQueryValue(query.status),
    scanStatus: reportQueryValue(query.scanStatus),
    userName: reportQueryValue(query.userName || query.staffName || query.loginId),
    syncStatus: reportQueryValue(query.syncStatus),
    upiRawQr: reportQueryValue(query.upiRawQr || query.rawUpi || query.rawQR || query.rawScan),
    role: reportQueryValue(query.role),
    deviceName: reportQueryValue(query.deviceName),
    deviceId: reportQueryValue(query.deviceId),
    entryMode: reportQueryValue(query.entryMode),
    entryChannel: reportQueryValue(query.entryChannel),
    entrySource: reportQueryValue(query.entrySource || query.scanSourceLabel || query.source),
    dealerName: reportQueryValue(query.dealerName),
    varianceType: reportQueryValue(query.varianceType).toLowerCase()
  };
  return enriched;
}

function reqSafeValue(value) {
  return String(value || '').trim();
}

function reportQueryValue(value) {
  const text = cleanText(value);
  return /^all(\s|$)/i.test(text) ? '' : text;
}

function isAggregationReport(reportType = '') {
  return DEDICATED_REPORT_BUILDERS.has(cleanText(reportType).toLowerCase());
}

function requireDealerForReport(payload = {}) {
  const query = normalizeReportQuery(payload);
  if (!query.dealerCode) {
    const error = new Error('Select dealer code first to view report');
    error.statusCode = 400;
    throw error;
  }
  return query;
}

function scopedReportQuery(req = {}) {
  const query = requireDealerForReport(req.query || {});
  const user = req.user || {};
  const permissionScope = {
    userId: cleanText(user.id || user._id || user.username || ''),
    role: auth.normalizeRole(user.role, ''),
    dealerAccess: Array.isArray(user.dealerAccess) ? user.dealerAccess.map((code) => cleanText(code).toUpperCase()).sort() : [],
    permissions: user.permissions || user.effectiveAccess || {}
  };
  query._viewer = createHash('sha256').update(JSON.stringify(permissionScope)).digest('hex');
  query._cacheUserTag = permissionScope.userId;
  return query;
}

function requireDealerForConsolidated(kind, payload = {}) {
  return requireDealerForReport(payload);
}

function reportErrorStatus(error) {
  if (isDatabaseConnectionError(error)) {
    markDatabaseUnavailable(error);
    return 503;
  }
  return error.statusCode || 500;
}

function reportErrorMessage(error) {
  return isDatabaseConnectionError(error) ? DATABASE_UNAVAILABLE_MESSAGE : error.message;
}

function splitBins(value) {
  const bins = cleanText(value)
    .split(/[|,;/]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  return [bins[0] || '', bins[1] || '', bins[2] || ''];
}

function splitAllBins(value) {
  return cleanText(value)
    .split(/[|,;/]+/)
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean);
}

function csvCell(value) {
  return `"${String(value === undefined || value === null ? '' : value).replace(/"/g, '""')}"`;
}

function uniqueBins(entries = []) {
  const counts = new Map();
  entries.forEach((entry) => {
    const bin = cleanText(entry.bin || entry.binLocation || entry.location || '');
    if (!bin) return;
    counts.set(bin, (counts.get(bin) || 0) + numberValue(entry.qty !== undefined ? entry.qty : entry.quantity, 1));
  });
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || sortText(a[0], b[0])).map(([bin]) => bin);
}

function binDisplay(entries = []) {
  const bins = uniqueBins(entries);
  return {
    bin1: bins[0] || '',
    bin2: bins[1] || '',
    bin3: bins[2] || '',
    otherBins: bins.slice(3).join(', ')
  };
}

function topThreeBins(entries = []) {
  const bins = uniqueBins(entries);
  return bins.concat(['', '', '']).slice(0, 3);
}

function actionForDifference(diffQty) {
  if (diffQty > 0) return 'Inward';
  if (diffQty < 0) return 'Outward';
  return 'Inventory Matched';
}

function statusLabel(row) {
  if (row.status === 'Extra Part') return 'Inventory Addition';
  if (Number(row.differenceQty || 0) > 0) return 'Increase';
  if (Number(row.differenceQty || 0) < 0) return 'Decrease';
  return 'Inventory Matched';
}

function formatDate(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return cleanText(value);
  return date.toISOString().slice(0, 10);
}

function reportFilter(query = {}) {
  query = normalizeReportQuery(query);
  const filter = inventoryRoute.buildListQuery(query);
  inventoryRoute.applyTestScanMode(filter, query.testScanMode || 'real');
  delete filter.category;
  const partNumber = query.partNumber || query.partNo || query.part;
  if (partNumber) filter.part = { $regex: String(partNumber).trim(), $options: 'i' };
  if (query.dealerName) filter.dealerName = { $regex: escapeRegExp(query.dealerName), $options: 'i' };
  applyReportMetadataFilters(filter, query);
  if (!query.syncStatus) filter.syncStatus = 'synced';
  filter.isDuplicate = { $ne: true };
  filter.isDeleted = { $ne: true };
  filter.deletedAt = null;
  return filter;
}

function appendAnd(filter, clause) {
  filter.$and = (filter.$and || []).concat([clause]);
}

function regexClause(fields, value) {
  const text = reportQueryValue(value);
  if (!text) return null;
  const regex = { $regex: escapeRegExp(text), $options: 'i' };
  return { $or: fields.map((field) => ({ [field]: regex })) };
}

function applyReportMetadataFilters(filter, query = {}) {
  const userClause = regexClause(['userName', 'staffName', 'loginId', 'userId'], query.userName);
  if (userClause) appendAnd(filter, userClause);
  if (query.syncStatus) filter.syncStatus = String(query.syncStatus).trim().toLowerCase();
  const rawClause = regexClause(['rawUpi', 'rawQR', 'rawScan', 'rawScanString', 'rawBarcode', 'upiNo', 'upiId'], query.upiRawQr);
  if (rawClause) appendAnd(filter, rawClause);
  if (query.role) filter.role = { $regex: escapeRegExp(String(query.role).trim()), $options: 'i' };
  if (query.deviceName) filter.deviceName = { $regex: escapeRegExp(query.deviceName), $options: 'i' };
  if (query.deviceId) filter.deviceId = { $regex: escapeRegExp(query.deviceId), $options: 'i' };
  if (query.entryMode) appendAnd(filter, { $or: [{ entryMode: { $regex: escapeRegExp(query.entryMode), $options: 'i' } }, { scanMode: { $regex: escapeRegExp(query.entryMode), $options: 'i' } }, { source: { $regex: escapeRegExp(query.entryMode), $options: 'i' } }] });
  if (query.entryChannel) appendAnd(filter, { $or: [{ entryChannel: { $regex: escapeRegExp(query.entryChannel), $options: 'i' } }, { source: { $regex: escapeRegExp(query.entryChannel), $options: 'i' } }, { deviceId: { $regex: escapeRegExp(query.entryChannel), $options: 'i' } }] });
  if (query.entrySource) appendAnd(filter, { $or: [{ scanSourceLabel: { $regex: escapeRegExp(query.entrySource), $options: 'i' } }, { source: { $regex: escapeRegExp(query.entrySource), $options: 'i' } }, { scanMode: { $regex: escapeRegExp(query.entrySource), $options: 'i' } }] });
  if (query.scanStatus) filter.scanStatus = String(query.scanStatus).trim().toUpperCase();
}

function sortText(a, b) {
  return String(a || '').localeCompare(String(b || ''));
}

function sortCategoryVarianceRows(a, b) {
  const categoryCompare = sortText(String(a.productCategory || '').replace(/\s+TOTAL$/i, ''), String(b.productCategory || '').replace(/\s+TOTAL$/i, ''));
  if (categoryCompare) return categoryCompare;
  const typeRank = { detail: 0, subtotal: 1, grandTotal: 2 };
  const typeCompare = (typeRank[a.rowType] || 0) - (typeRank[b.rowType] || 0);
  if (typeCompare) return typeCompare;
  const actionRank = new Map(CATEGORY_VARIANCE_ACTIONS.map((action, index) => [action.toUpperCase(), index]));
  return (actionRank.get(String(a.action || '').toUpperCase()) ?? 99) - (actionRank.get(String(b.action || '').toUpperCase()) ?? 99);
}

function normalizePartNumber(value) {
  return normalizePartNo(value);
}

function normalizeCategory(value) {
  return canonicalizePartCategory(value);
}

function displayCategory(value) {
  return canonicalizePartCategory(value);
}

function reportCategory(row = {}) {
  return displayCategory(row.productCategory || '');
}

function displayAction(value) {
  const text = cleanText(value).toLowerCase().replace(/[\s_-]+/g, ' ');
  if (!text) return '';
  if (text.includes('inventory addition') || text.includes('opening') || text.includes('master addition') || text.includes('stock addition')) return 'Inventory Addition';
  if (text.includes('inventory matched') || text === 'matched') return 'Inventory Matched';
  if (text.includes('damage')) return 'Damage';
  if (text.includes('fitted')) return 'Fitted';
  if (text.includes('outward') || text.includes('sale') || text.includes('issue') || text.includes('short')) return 'Outward';
  if (text.includes('inward')) return 'Inward';
  return '';
}

function actionForScan(scan = {}) {
  return displayAction(scan.action || scan.transactionType || scan.movementType || scan.type || scan.scanType);
}

function physicalScanQty(scan = {}) {
  return stockMovementQuantity(scan);
}

function binPhysicalScanQty(scan = {}) {
  return physicalScanQty(scan);
}

function fittedScanQty(scan = {}) {
  return fittedWorkshopQuantity(scan);
}

function binDisplayWithFitted(entries = []) {
  const nonFitted = entries.filter((scan) => !fittedScanQty(scan)).map((scan) => (
    cleanText(scan.scanType || scan.type).toUpperCase() === 'FITTED' && ['RETURNED_TO_BIN', 'CANCELLED'].includes(fittedStatus(scan))
      ? { ...scan, binLocation: scan.returnedToBin || scan.stockDeductedFromBin || scan.binLocation || scan.bin }
      : scan
  ));
  return binDisplay(nonFitted);
}

function fittedDetails(scans = []) {
  const fittedScans = scans.filter((scan) => fittedScanQty(scan));
  return {
    fittedScans,
    fittedQty: fittedScans.reduce((sum, scan) => sum + fittedScanQty(scan), 0),
    fittedRegdNo: Array.from(new Set(fittedScans.map((scan) => cleanText(scan.regdNo)).filter(Boolean))).join(', '),
    fittedJobCardNo: Array.from(new Set(fittedScans.map((scan) => cleanText(scan.jobCardNo)).filter(Boolean))).join(', ')
  };
}

function signedVarianceQty(action, qty) {
  const amount = Math.abs(numberValue(qty, 0));
  switch (action) {
    case 'Inventory Addition':
    case 'Inward':
      return amount;
    case 'Outward':
    case 'Fitted':
    case 'Damage':
      return -amount;
    case 'Inventory Matched':
      return 0;
    default:
      return amount;
  }
}

function rowStatus(diffQty) {
  if (diffQty > 0) return 'Excess';
  if (diffQty < 0) return 'Short';
  return 'Inventory Matched';
}

function partwiseStatus({ mrp = 0, physicalQty = 0, fittedQty = 0, systemQty = 0 }) {
  const actual = Number(physicalQty || 0) + Number(fittedQty || 0);
  const system = Number(systemQty || 0);
  return actual === system ? 'Inventory Matched' : actual > system ? 'Excess' : 'Short';
}

function partwiseAction(varianceQty, hasSystemStock, physicalQty, status = '') {
  if (status === 'MRP Pending') return 'Update MRP';
  if (varianceQty > 0) return 'Excess';
  if (varianceQty < 0) return 'Short';
  return 'Inventory Matched';
}

function applyVarianceFilter(rows, varianceType) {
  switch (cleanText(varianceType).toLowerCase()) {
    case 'matched':
      return rows.filter((row) => ['Matched', 'Inventory Matched'].includes(row.status));
    case 'short':
      return rows.filter((row) => Number(row.differenceQty || 0) < 0);
    case 'excess':
      return rows.filter((row) => Number(row.differenceQty || 0) > 0);
    case 'extra':
    case 'inventory-addition':
      return rows.filter((row) => row.status === 'Extra Part');
    case 'not-scanned':
      return rows.filter((row) => Number(row.systemQty || 0) > 0 && Number(row.physicalQty || 0) === 0);
    case 'damage':
      return rows.filter((row) => Number(row.damageQty || 0) > 0);
    case 'non-moving':
      return rows.filter((row) => Number(row.systemQty || 0) > 0 && Number(row.physicalQty || 0) === 0);
    default:
      return rows;
  }
}

function applyHeaderStyle(sheet) {
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153A5B' } };
  header.alignment = { vertical: 'middle', horizontal: 'center' };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: Math.max(sheet.columnCount, 1) }
  };
}

function highlightTotalDealerStockQty(sheet, columns, headerRowNumber = 1) {
  const emphasizedHeaders = new Set([
    'totaldealerstockqty',
    'actualstockvaluedlc',
    'dmsstockvaluedlc'
  ]);
  const currentPhysicalHeaders = new Set([
    'currentphysicalqty',
    'currentphysicalquantity',
    'currentphysicalvaluedlc',
    'currentphysicalstockvaluedlc'
  ]);
  const columnIndexes = (columns || []).reduce((indexes, column, index) => {
    const key = String(column.key || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const header = String(column.header || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (emphasizedHeaders.has(key) || emphasizedHeaders.has(header)) indexes.push(index + 1);
    return indexes;
  }, []);
  columnIndexes.forEach((excelColumn) => {
    const headerCell = sheet.getRow(headerRowNumber).getCell(excelColumn);
    headerCell.font = { bold: true, color: { argb: 'FF1F2937' } };
    headerCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFD966' } };
    for (let rowNumber = headerRowNumber + 1; rowNumber <= sheet.rowCount; rowNumber += 1) {
      const cell = sheet.getRow(rowNumber).getCell(excelColumn);
      cell.font = { bold: true, color: { argb: 'FF1F2937' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
    }
  });
  (columns || []).forEach((column, index) => {
    const key = String(column.key || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const header = String(column.header || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!currentPhysicalHeaders.has(key) && !currentPhysicalHeaders.has(header) && header !== 'currentphysicalqty') return;
    const excelColumn = index + 1;
    const headerCell = sheet.getRow(headerRowNumber).getCell(excelColumn);
    headerCell.font = { bold: true, color: { argb: 'FF7A1736' } };
    headerCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8C8D8' } };
    for (let rowNumber = headerRowNumber + 1; rowNumber <= sheet.rowCount; rowNumber += 1) {
      const cell = sheet.getRow(rowNumber).getCell(excelColumn);
      cell.font = { bold: true, color: { argb: 'FF7A1736' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFE3EC' } };
    }
  });
}

function addSheet(workbook, name, columns, rows) {
  const sheet = workbook.addWorksheet(name);
  const activeColumns = (columns || []).filter((column) => !isRemovedReportColumn(column));
  sheet.columns = activeColumns.map((column) => ({
    header: column.header,
    key: column.key,
    width: column.width || 18
  }));
  rows.forEach((row) => {
    const formatted = stripRemovedReportFields(row);
    activeColumns.forEach((column) => {
      if (isDateLikeKey(column.key) && formatted[column.key]) {
        formatted[column.key] = formatIstDateTime(formatted[column.key]) || formatted[column.key];
      }
    });
    sheet.addRow(formatDateLikeFields(formatted));
  });
  applyHeaderStyle(sheet);
  sheet.eachRow((row) => {
    row.eachCell((cell) => {
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
    });
  });
  highlightTotalDealerStockQty(sheet, activeColumns);
  return sheet;
}

function requestedReportColumnKeys(query = {}) {
  return String(query.columns || query.fields || '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);
}

function hasRequestedReportColumns(query = {}) {
  return requestedReportColumnKeys(query).length > 0;
}

function selectedReportColumns(columns = [], query = {}) {
  const selected = requestedReportColumnKeys(query);
  const activeColumns = (columns || []).filter((column) => !isRemovedReportColumn(column));
  if (!selected.length) return activeColumns;
  const byKey = new Map(activeColumns.map((column) => [column.key, column]));
  const ordered = selected.map((key) => byKey.get(key)).filter(Boolean);
  return ordered.length ? ordered : activeColumns;
}

async function sendSelectedColumnsWorkbook(res, filename, sheetName, columns, rows, query = {}) {
  return sendCachedDownload(res, 'report-download', {
    ...query,
    downloadType: 'selected-columns',
    filename: filename.replace(/\.xlsx$/i, ''),
    sheetName: sheetName.slice(0, 31),
    selectedColumns: requestedReportColumnKeys(query).join('|')
  }, async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Daksh Inventory v2';
    workbook.created = new Date();
    addSheet(workbook, sheetName.slice(0, 31), selectedReportColumns(columns, query), rows);
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }, {
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    contentDisposition: `attachment; filename="${filename.replace(/\.xlsx$/i, '')}.xlsx"`
  });
}

function partwiseHistoricalInwardTotals(rows = []) {
  return (rows || []).reduce((totals, row) => {
    totals.actualInwardScannedQty += Number(row.actualInwardScannedQty || 0);
    totals.actualInwardScannedDlcValue += Number(row.actualInwardScannedDlcValue || 0);
    return totals;
  }, { actualInwardScannedQty: 0, actualInwardScannedDlcValue: 0 });
}

async function sendSelectedPartwiseInventoryAuditWorkbook(res, data, query = {}) {
  const columns = selectedReportColumns(data.columns, query);
  return sendCachedDownload(res, 'report-download', {
    ...query,
    downloadType: 'selected-partwise-audit-columns',
    selectedColumns: requestedReportColumnKeys(query).join('|')
  }, async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Daksh Inventory v2';
    workbook.created = new Date();
    await addPartwiseInventoryAuditSheet(workbook, data, 'Part Inventory Audit Report', columns);
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }, {
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    contentDisposition: 'attachment; filename="Partwise_Inventory_Audit_Report.xlsx"'
  });
}

async function buildLegacyReportData(query = {}) {
  query = normalizeReportQuery(query);
  const filter = reportFilter(query);
  const masterFilter = {};
  if (query.category) masterFilter.category = String(query.category).trim();
  if (query.partNumber || query.partNo || query.part) {
    masterFilter.partNo = { $regex: String(query.partNumber || query.partNo || query.part).trim(), $options: 'i' };
  }
  if (query.bin) masterFilter.bin = { $regex: String(query.bin).trim(), $options: 'i' };
  if (query.dealerCode) masterFilter.$or = [
    { dealerCode: String(query.dealerCode).trim().toUpperCase() },
    { dealerCode: '' },
    { dealerCode: { $exists: false } }
  ];
  const [filteredMasterParts, rawScans, dealers, audits] = await Promise.all([
    MasterPart.find(masterFilter).sort({ partNo: 1 }).lean(),
    Inventory.find(filter).select(REPORT_SCAN_SELECT).sort({ timestamp: -1 }).lean(),
    Dealer.find({}).sort({ dealerName: 1 }).lean(),
    Audit.find({}).sort({ createdAt: -1 }).lean()
  ]);
  const scans = applyMovementCountRules(uniqueReportScans(rawScans.map(inventoryRoute.publicScan)));

  const scanPartNumbers = Array.from(new Set(scans.map((scan) => normalizePartNumber(scan.partNumber || scan.part)).filter(Boolean)));
  const extraMasterParts = scanPartNumbers.length
    ? await MasterPart.find({ $or: [{ normalizedPartNumber: { $in: scanPartNumbers } }, { partNo: { $in: scanPartNumbers } }, { partNumber: { $in: scanPartNumbers } }] }).lean()
    : [];
  const masterByPart = new Map();
  filteredMasterParts.concat(extraMasterParts).forEach((part) => {
    const partNo = masterPartNumber(part);
    if (partNo) masterByPart.set(partNo, part);
  });
  const masterParts = filteredMasterParts;
  const scanTotals = new Map();
  const countedTotals = new Map();
  const damageTotals = new Map();
  const scanByPart = new Map();

  scans.forEach((scan) => {
    const partNo = normalizePartNumber(scan.partNumber || scan.part);
    scan.part = partNo;
    scan.partNumber = partNo;
    const master = masterByPart.get(partNo);
    if (master) {
      scan.partName = rowDescription(scan, master);
      scan.partDescription = rowDescription(scan, master);
      scan.category = rowCategory(scan, master);
      scan.productCategory = rowCategory(scan, master);
      scan.bin = scan.bin || scan.binLocation || master.bin || master.binLocation;
      scan.binLocation = scan.binLocation || scan.bin || master.bin || master.binLocation;
      scan = Object.assign(scan, decorateScanValue(scan));
      scan = Object.assign(scan, scanWithSavedAuditPrice(scan, master));
      scan.dealerCode = scan.dealerCode || master.dealerCode;
    }

    const qty = physicalScanQty(scan);
    scanTotals.set(partNo, (scanTotals.get(partNo) || 0) + qty);
    if (scan.type === 'DAMAGE') {
      damageTotals.set(partNo, (damageTotals.get(partNo) || 0) + Math.abs(qty));
    } else {
      countedTotals.set(partNo, (countedTotals.get(partNo) || 0) + qty);
    }
    if (!scanByPart.has(partNo)) scanByPart.set(partNo, []);
    scanByPart.get(partNo).push(scan);
  });

  const rows = masterParts.map((part) => {
    const relatedScans = scanByPart.get(part.partNo) || [];
    const valueSummary = rowValueSummary(relatedScans, part);
    const displayMrp = valuationRateForDisplay(valueSummary);
    const systemQty = Number(part.openingStockQty || 0);
    const physicalQty = Number(scanTotals.get(part.partNo) || 0);
    const fittedQty = relatedScans.reduce((sum, scan) => sum + fittedScanQty(scan), 0);
    const totalDealerStockQty = Math.max(0, physicalQty + fittedQty);
    const countedQty = Number(countedTotals.get(part.partNo) || 0);
    const damageQty = Number(damageTotals.get(part.partNo) || 0);
    const diffQty = totalDealerStockQty - systemQty;
    const shortQty = systemQty > totalDealerStockQty ? systemQty - totalDealerStockQty : 0;
    const excessQty = totalDealerStockQty > systemQty ? totalDealerStockQty - systemQty : 0;
    const binLocation = part.binLocation || part.bin || '';
    const physicalBins = binDisplay(scanByPart.get(part.partNo) || []);
    const systemBins = splitBins(binLocation);
    return {
      partNo: part.partNo,
      partNumber: part.partNo,
      partName: part.partName,
      model: part.model,
      year: part.year,
      category: displayCategory(part.productCategory || part.category || ''),
      productCategory: displayCategory(part.productCategory || part.category || ''),
      bin: binLocation,
      binLocation,
      mrp: displayMrp,
      currentCatalogueMRP: valueSummary.currentCatalogueMRP,
      totalQty: valueSummary.totalQty,
      scannedQty: valueSummary.scannedQty,
      manualQty: valueSummary.manualQty,
      averageScannedMRP: valueSummary.averageScannedMRP,
      minScannedMRP: valueSummary.minScannedMRP,
      maxScannedMRP: valueSummary.maxScannedMRP,
      totalScanValue: valueSummary.totalScanValue,
      totalManualValue: valueSummary.totalManualValue,
      finalInventoryValue: valueSummary.finalInventoryValue,
      dlc: Number(part.dlc || 0),
      systemQty,
      dmsQty: systemQty,
      physicalQty,
      physicalBinQty: physicalQty,
      fittedQty,
      fittedWorkshopQty: fittedQty,
      totalDealerStockQty,
      shortQty,
      excessQty,
      netDifference: diffQty,
      countedQty,
      manualQty: valueSummary.manualQty,
      damageQty,
      totalAuditQty: physicalQty,
      reservedQty: Number(part.reservedQty || 0),
      physicalBin1: physicalBins.bin1,
      physicalBin2: physicalBins.bin2,
      physicalBin3: physicalBins.bin3,
      otherBinLocations: physicalBins.otherBins,
      systemBin1: systemBins[0],
      systemBin2: systemBins[1],
      systemBin3: systemBins[2],
      systemMrpValue: 0,
      physicalMrpValue: valueSummary.finalInventoryValue,
      systemDlcValue: money(systemQty * Number(part.dlc || 0)),
      physicalDlcValue: money(physicalQty * Number(part.dlc || 0)),
      differenceQty: diffQty,
      varianceQty: Math.abs(diffQty),
      varianceValue: valueSummary.finalInventoryValue,
      differenceMrpValue: valueSummary.finalInventoryValue,
      differenceDlcValue: money(diffQty * Number(part.dlc || 0)),
      status: rowStatus(diffQty),
      rawScanProof: (scanByPart.get(part.partNo) || []).map((scan) => scan.rawScan).filter(Boolean).slice(0, 5).join(' | ')
    };
  });

  const extraParts = [];
  scanTotals.forEach((physicalQty, partNo) => {
    if (masterByPart.has(partNo)) return;
    const related = scanByPart.get(partNo) || [];
    const first = related[0] || {};
    const countedQty = Number(countedTotals.get(partNo) || 0);
    const fittedQty = related.reduce((sum, scan) => sum + fittedScanQty(scan), 0);
    const totalDealerStockQty = Math.max(0, physicalQty + fittedQty);
    const damageQty = Number(damageTotals.get(partNo) || 0);
    const physicalBins = binDisplay(related);
    const master = masterByPart.get(partNo);
    const partName = first.partName || (master ? master.partName : '');
    const category = displayCategory(master ? (master.productCategory || master.category || '') : '');
    const binLocation = first.binLocation || first.bin || (master ? master.binLocation || master.bin : '');
    const valueSummary = rowValueSummary(related, master || {});
    const mrp = valuationRateForDisplay(valueSummary);
    extraParts.push({
      partNo,
      partNumber: partNo,
      partName,
      model: first.model || '',
      year: first.year || '',
      category,
      bin: binLocation,
      binLocation,
      mrp,
      currentCatalogueMRP: valueSummary.currentCatalogueMRP,
      totalQty: valueSummary.totalQty,
      scannedQty: valueSummary.scannedQty,
      manualQty: valueSummary.manualQty,
      averageScannedMRP: valueSummary.averageScannedMRP,
      minScannedMRP: valueSummary.minScannedMRP,
      maxScannedMRP: valueSummary.maxScannedMRP,
      totalScanValue: valueSummary.totalScanValue,
      totalManualValue: valueSummary.totalManualValue,
      finalInventoryValue: valueSummary.finalInventoryValue,
      dlc: 0,
      systemQty: 0,
      dmsQty: 0,
      physicalQty,
      physicalBinQty: physicalQty,
      fittedQty,
      fittedWorkshopQty: fittedQty,
      totalDealerStockQty,
      shortQty: 0,
      excessQty: totalDealerStockQty,
      netDifference: totalDealerStockQty,
      countedQty,
      manualQty: valueSummary.manualQty,
      damageQty,
      totalAuditQty: physicalQty,
      reservedQty: 0,
      physicalBin1: physicalBins.bin1,
      physicalBin2: physicalBins.bin2,
      physicalBin3: physicalBins.bin3,
      otherBinLocations: physicalBins.otherBins,
      systemBin1: '',
      systemBin2: '',
      systemBin3: '',
      systemMrpValue: 0,
      physicalMrpValue: valueSummary.finalInventoryValue,
      systemDlcValue: 0,
      physicalDlcValue: 0,
      differenceQty: totalDealerStockQty,
      varianceQty: totalDealerStockQty,
      varianceValue: valueSummary.finalInventoryValue,
      differenceMrpValue: valueSummary.finalInventoryValue,
      differenceDlcValue: 0,
      status: 'Extra Part',
      rawScanProof: related.map((scan) => scan.rawScan).filter(Boolean).slice(0, 5).join(' | ')
    });
  });

  const allFinalRows = rows.sort((a, b) => sortText(a.partNo, b.partNo));
  let finalRows = applyVarianceFilter(allFinalRows, query.varianceType);
  if (query.category) finalRows = finalRows.filter((row) => new RegExp(escapeRegExp(query.category), 'i').test(row.category || ''));
  if (query.bin) finalRows = finalRows.filter((row) => new RegExp(escapeRegExp(query.bin), 'i').test(row.binLocation || row.bin || ''));
  const categoryMap = new Map();
  finalRows.forEach((row) => {
    const key = reportCategory(row);
    const item = categoryMap.get(key) || {
      category: key,
      systemQty: 0,
      physicalQty: 0,
      differenceQty: 0,
      differenceMrpValue: 0,
      differenceDlcValue: 0,
      matched: 0,
      short: 0,
      excess: 0
    };
    item.systemQty += row.systemQty;
    item.physicalQty += row.physicalQty;
    item.differenceQty += row.differenceQty;
    item.differenceMrpValue = money(item.differenceMrpValue + row.differenceMrpValue);
    item.differenceDlcValue = money(item.differenceDlcValue + row.differenceDlcValue);
    if (['Matched', 'Inventory Matched'].includes(row.status)) item.matched += 1;
    if (row.status === 'Short') item.short += 1;
    if (row.status === 'Excess' || row.status === 'Extra Part') item.excess += 1;
    categoryMap.set(key, item);
  });

  const now = new Date();
  const selectedDealer = query.dealerCode
    ? dealers.find((dealer) => dealer.dealerCode === String(query.dealerCode).trim().toUpperCase())
    : (query.dealerName ? dealers.find((dealer) => new RegExp(escapeRegExp(query.dealerName), 'i').test(dealer.dealerName || '')) : null);
  const selectedAudit = query.auditId
    ? audits.find((audit) => audit.auditId === String(query.auditId).trim())
    : (selectedDealer && selectedDealer.currentAuditId ? audits.find((audit) => audit.auditId === selectedDealer.currentAuditId) : null);
  const summary = [{
    generatedAt: formatIstDateTime(now),
    dealerName: query.dealerName || (selectedDealer ? selectedDealer.dealerName : 'All'),
    dealerCode: query.dealerCode || 'All',
    auditId: query.auditId || 'All',
    fromDate: query.from || '',
    toDate: query.to || '',
    category: query.category || 'All',
    partNumber: query.partNumber || 'All',
    binLocation: query.bin || 'All',
    varianceType: query.varianceType || 'All',
    scanType: query.type || 'All',
    totalMasterParts: masterParts.length,
    totalScans: scans.length,
    totalSystemQty: finalRows.reduce((sum, row) => sum + row.systemQty, 0),
    totalPhysicalQty: finalRows.reduce((sum, row) => sum + row.physicalQty, 0),
    totalFittedWorkshopQty: finalRows.reduce((sum, row) => sum + row.fittedWorkshopQty, 0),
    totalDealerStockQty: finalRows.reduce((sum, row) => sum + row.totalDealerStockQty, 0),
    totalDealerStockValueDLC: money(finalRows.reduce((sum, row) => sum + Number(row.totalDealerStockQty || 0) * Number(row.dlc || 0), 0)),
    totalSystemMrpValue: money(finalRows.reduce((sum, row) => sum + row.systemMrpValue, 0)),
    totalPhysicalMrpValue: money(finalRows.reduce((sum, row) => sum + row.physicalMrpValue, 0)),
    matched: finalRows.filter((row) => ['Matched', 'Inventory Matched'].includes(row.status)).length,
    short: finalRows.filter((row) => row.status === 'Short').length,
    excess: finalRows.filter((row) => row.status === 'Excess' || row.status === 'Extra Part').length,
    notScanned: finalRows.filter((row) => row.physicalQty === 0 && row.systemQty > 0).length
  }];

  return {
    filters: query,
    summary,
    selectedDealer,
    selectedAudit,
    allFinalRows,
    finalRows,
    categoryRows: Array.from(categoryMap.values()).sort((a, b) => sortText(a.category, b.category)),
    scans,
    damageRows: scans.filter((scan) => scan.type === 'DAMAGE' || scan.scanType === 'DAMAGE'),
    openingRows: masterParts,
    oilRows: finalRows.filter((row) => /oil|lube|lubricant/i.test(row.category || row.partName)),
    accessoryRows: finalRows.filter((row) => /accessor/i.test(row.category || row.partName)),
    nonMovingRows: finalRows.filter((row) => row.systemQty > 0 && row.physicalQty === 0),
    highValueNonMovingRows: finalRows.filter((row) => row.systemQty > 0 && row.physicalQty === 0 && row.mrp >= 5000).sort((a, b) => b.mrp - a.mrp),
    binRows: finalRows.map((row) => ({
      bin: row.bin,
      partNumber: row.partNumber || row.partNo,
      partDescription: row.partDescription || row.partName,
      productCategory: displayCategory(row.productCategory || ''),
      systemQty: row.systemQty,
      physicalQty: row.physicalQty,
      differenceQty: row.differenceQty,
      status: row.status
    })),
    rawLogRows: finalRows.map((row) => ({
      partNumber: row.partNumber || row.partNo,
      countedQuantity: row.physicalQty,
      dlc: row.dlc || 0,
      finalInventoryValue: money(Number(row.physicalQty || 0) * Number(row.dlc || 0)),
      variance: row.differenceQty,
      action: actionForDifference(Number(row.differenceQty || 0)),
      status: row.status
    })),
    dealerBackupRows: dealers.map((dealer) => ({
      dealerName: dealer.dealerName,
      dealerCode: dealer.dealerCode,
      brand: dealer.brand,
      location: dealer.location,
      currentAuditId: dealer.currentAuditId,
      auditName: dealer.auditName,
      auditorName: dealer.auditorName,
      generalManager: dealer.generalManager,
      spmName: dealer.spmName
    })),
    dealers,
    audits
  };
}

function finalColumns() {
  return [
    { header: 'Part Number', key: 'partNumber', width: 16 },
    { header: 'Part Description', key: 'partDescription', width: 28 },
    { header: 'Product Category', key: 'productCategory', width: 20 },
    { header: 'MRP', key: 'mrp', width: 12 },
    { header: 'DLC', key: 'dlc', width: 12 },
    { header: 'Pricing Status', key: 'pricingStatus', width: 24 },
    { header: 'Pricing Source', key: 'pricingSource', width: 20 },
    { header: 'MRP Price Date', key: 'mrpPriceDate', width: 20 },
    { header: 'DLC Price Date', key: 'dlcPriceDate', width: 20 },
    { header: 'Latest MRP Effective Date', key: 'latestMrpEffectiveDate', width: 24 },
    { header: 'Physical Qty', key: 'physicalQty', width: 14 },
    { header: 'Fitted Qty', key: 'fittedQty', width: 12 },
    { header: 'Total Dealer Stock Qty', key: 'totalDealerStockQty', width: 22 },
    { header: 'Damage Qty', key: 'damageQty', width: 12 },
    { header: 'Inward Qty', key: 'inwardQty', width: 12 },
    { header: 'Outward Qty', key: 'outwardQty', width: 12 },
    { header: 'System Qty', key: 'systemQty', width: 12 },
    { header: 'Variance Qty', key: 'varianceQty', width: 14 },
    { header: 'Actual Stock Value (DLC)', key: 'actualStockValue', width: 24 },
    { header: 'DMS Stock Value (DLC)', key: 'dmsStockValue', width: 24 },
    { header: 'Variance Value (DLC)', key: 'varianceStockValue', width: 22 },
    { header: 'Actual MRP Value (Reference)', key: 'actualMrpValue', width: 28 },
    { header: 'DMS MRP Value (Reference)', key: 'dmsMrpValue', width: 28 },
    { header: 'Variance MRP Value (Reference)', key: 'varianceMrpValue', width: 30 },
    { header: 'Inventory Risk Status', key: 'inventoryRiskStatus', width: 22 },
    { header: 'Action / Remarks', key: 'actionRemarks', width: 34 },
    { header: 'Bin Locations', key: 'binLocations', width: 32 }
  ];
}

function scanColumns() {
  return [
    { header: 'Time', key: 'time', width: 22 },
    { header: 'Part Number', key: 'partNumber', width: 16 },
    { header: 'Part Description', key: 'partDescription', width: 28 },
    { header: 'Model', key: 'model', width: 16 },
    { header: 'Manufacturing Year', key: 'manufacturingYear', width: 18 },
    { header: 'Product Category', key: 'productCategory', width: 20 },
    { header: 'MRP', key: 'mrp', width: 12 },
    { header: 'DLC', key: 'dlc', width: 12 },
    { header: 'Product Group', key: 'productGroup', width: 18 },
    { header: 'Product SubGroup', key: 'partSubGroup', width: 18 },
    { header: 'Qty', key: 'qty', width: 10 },
    { header: 'Type', key: 'type', width: 12 },
    { header: 'Bin', key: 'bin', width: 12 },
    { header: 'Regd No', key: 'regdNo', width: 16 },
    { header: 'Job Card No', key: 'jobCardNo', width: 18 },
    { header: 'Fitted Qty', key: 'fittedQty', width: 14 },
    { header: 'Auto Detected Bin', key: 'autoDetectedBin', width: 20 },
    { header: 'Stock Deducted From Bin', key: 'stockDeductedFromBin', width: 24 },
    { header: 'Dealer Code', key: 'dealerCode', width: 14 },
    { header: 'Dealer Name', key: 'dealerName', width: 24 },
    { header: 'Audit ID', key: 'auditId', width: 24 },
    { header: 'Device', key: 'deviceId', width: 20 },
    { header: 'Entry Mode', key: 'entryMode', width: 18 },
    { header: 'Entry Channel', key: 'entryChannel', width: 16 },
    { header: 'Entry Source', key: 'scanSourceLabel', width: 24 },
    { header: 'Staff', key: 'staffName', width: 18 },
    { header: 'Raw Scan', key: 'rawScan', width: 45 },
    { header: 'Warnings', key: 'warnings', width: 32 }
  ];
}

async function createWorkbook(query) {
  const [data, categoryVarianceData, partwiseInventoryAuditData] = await Promise.all([
    cachedBuildReportData(query),
    cachedBuildCategoryWiseVarianceSummary(query),
    cachedBuildPartwiseInventoryAuditReport(query)
  ]);
  await validateValuationReports(query, { category: categoryVarianceData, partwise: partwiseInventoryAuditData });
  const valuationTotals = stockValuationTotals(partwiseInventoryAuditData.rows);
  (data.summary || []).forEach((row) => Object.assign(row, {
    totalDmsDlcValue: valuationTotals.dmsDlcTotal,
    totalActualDlcValue: valuationTotals.actualDlcTotal,
    totalDmsMrpValue: valuationTotals.dmsMrpTotal,
    totalActualMrpValue: valuationTotals.actualMrpTotal,
    valuationBasis: 'DLC'
  }));
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Daksh Inventory v2';
  workbook.created = new Date();

  addSheet(workbook, 'Audit Summary', [
    { header: 'Generated At', key: 'generatedAt', width: 24 },
    { header: 'Dealer Code', key: 'dealerCode', width: 16 },
    { header: 'Audit ID', key: 'auditId', width: 24 },
    { header: 'From Date', key: 'fromDate', width: 14 },
    { header: 'To Date', key: 'toDate', width: 14 },
    { header: 'Category', key: 'category', width: 18 },
    { header: 'Scan Type', key: 'scanType', width: 12 },
    { header: 'Master Parts', key: 'totalMasterParts', width: 14 },
    { header: 'Scans', key: 'totalScans', width: 10 },
    { header: 'System Qty', key: 'totalSystemQty', width: 14 },
    { header: 'Physical Qty', key: 'totalPhysicalQty', width: 14 },
    { header: 'Workshop / Fitted Qty', key: 'totalFittedWorkshopQty', width: 22 },
    { header: 'Total Dealer Stock Qty', key: 'totalDealerStockQty', width: 22 },
    { header: 'DMS Stock Value (DLC)', key: 'totalDmsDlcValue', width: 22 },
    { header: 'Actual Stock Value (DLC)', key: 'totalActualDlcValue', width: 24 },
    { header: 'DMS MRP Value (Reference)', key: 'totalDmsMrpValue', width: 26 },
    { header: 'Actual MRP Value (Reference)', key: 'totalActualMrpValue', width: 28 },
    { header: 'Matched', key: 'matched', width: 10 },
    { header: 'Short', key: 'short', width: 10 },
    { header: 'Excess', key: 'excess', width: 10 },
    { header: 'Not Scanned', key: 'notScanned', width: 14 }
  ], data.summary);

  addSheet(workbook, 'Final Compile Report', finalColumns(), data.finalRows);
  await addPartwiseInventoryAuditSheet(workbook, partwiseInventoryAuditData);
  if (partwiseInventoryAuditData.pricingIssues && partwiseInventoryAuditData.pricingIssues.length) {
    addSheet(workbook, 'Missing DLC Report', [
      { header: 'Part Number', key: 'partNumber', width: 18 },
      { header: 'Part Description', key: 'partDescription', width: 34 },
      { header: 'Product Category', key: 'productCategory', width: 20 },
      { header: 'MRP', key: 'mrp', width: 12, numFmt: '#,##0.00' },
      { header: 'DLC', key: 'dlc', width: 12, numFmt: '#,##0.00' },
      { header: 'Pricing Status', key: 'pricingStatus', width: 24 },
      { header: 'Pricing Source', key: 'pricingSource', width: 20 },
      { header: 'System Qty', key: 'systemQty', width: 14, numFmt: '#,##0.00' },
      { header: 'Physical Qty', key: 'physicalQty', width: 14, numFmt: '#,##0.00' },
      { header: 'DMS Value (DLC)', key: 'dmsStockValue', width: 18, numFmt: '#,##0.00' },
      { header: 'Actual Value (DLC)', key: 'actualStockValue', width: 18, numFmt: '#,##0.00' },
      { header: 'Warnings', key: 'warnings', width: 36 }
    ], partwiseInventoryAuditData.pricingIssues.map((row) => ({
      ...row,
      warnings: Array.isArray(row.warnings) ? row.warnings.join(' | ') : row.pricingStatus || ''
    })));
  }
  addCategoryWiseVarianceSheet(workbook, categoryVarianceData);

  addSheet(workbook, 'Counting Raw Data', scanColumns(), data.scans.map((scan) => ({ ...scan, time: scan.timestamp, warnings: (scan.warnings || []).join(', ') })));
  addSheet(workbook, 'Damage Report', scanColumns(), data.damageRows.map((scan) => ({ ...scan, time: scan.timestamp, warnings: (scan.warnings || []).join(', ') })));
  addSheet(workbook, 'Opening Stock / DMS Stock', [
    { header: 'Part Number', key: 'partNumber', width: 16 },
    { header: 'Part Description', key: 'partDescription', width: 28 },
    { header: 'Model', key: 'model', width: 16 },
    { header: 'Year', key: 'year', width: 10 },
    { header: 'Category', key: 'category', width: 18 },
    { header: 'MRP', key: 'mrp', width: 12 },
    { header: 'DLC', key: 'dlc', width: 12 },
    { header: 'Bin', key: 'bin', width: 12 },
    { header: 'Active Status', key: 'activeStatus', width: 14 },
    { header: 'Opening Stock Qty', key: 'openingStockQty', width: 18 }
  ], data.openingRows);
  addSheet(workbook, 'Transaction Log', scanColumns(), data.scans.map((scan) => ({ ...scan, time: scan.timestamp, warnings: (scan.warnings || []).join(', ') })));
  addSheet(workbook, 'Oil / Lube Report', finalColumns(), data.oilRows);
  addSheet(workbook, 'Accessories Report', finalColumns(), data.accessoryRows);
  addSheet(workbook, 'Non Moving Parts', finalColumns(), data.nonMovingRows);
  addSheet(workbook, 'High Value Non Moving Parts', finalColumns(), data.highValueNonMovingRows);
  addSheet(workbook, 'Bin Location Report', [
    { header: 'Bin', key: 'bin', width: 16 },
    { header: 'Part Number', key: 'partNumber', width: 16 },
    { header: 'Part Description', key: 'partDescription', width: 28 },
    { header: 'Model', key: 'model', width: 16 },
    { header: 'Manufacturing Year', key: 'manufacturingYear', width: 18 },
    { header: 'Product Category', key: 'productCategory', width: 20 },
    { header: 'MRP', key: 'mrp', width: 12 },
    { header: 'DLC', key: 'dlc', width: 12 },
    { header: 'Product Group', key: 'productGroup', width: 18 },
    { header: 'Product SubGroup', key: 'partSubGroup', width: 18 },
    { header: 'System Qty', key: 'systemQty', width: 14 },
    { header: 'Physical Bin Qty', key: 'physicalBinQty', width: 18 },
    { header: 'Actual Audit Qty', key: 'actualAuditQty', width: 18 },
    { header: 'Part Total Physical Qty', key: 'partLevelPhysicalQty', width: 22 },
    { header: 'Part Level Difference Qty', key: 'differenceQty', width: 22 },
    { header: 'Status', key: 'status', width: 14 }
  ], data.binRows);
  addSheet(workbook, 'Raw UPI Scan Log', [
    { header: 'Time', key: 'time', width: 22 },
    { header: 'Raw Scan', key: 'rawScan', width: 50 },
    { header: 'Part Number', key: 'partNumber', width: 16 },
    { header: 'Part Description', key: 'partDescription', width: 28 },
    { header: 'Model', key: 'model', width: 16 },
    { header: 'Manufacturing Year', key: 'manufacturingYear', width: 18 },
    { header: 'Product Category', key: 'productCategory', width: 20 },
    { header: 'MRP', key: 'mrp', width: 12 },
    { header: 'DLC', key: 'dlc', width: 12 },
    { header: 'Qty', key: 'qty', width: 10 },
    { header: 'Type', key: 'type', width: 12 },
    { header: 'Bin', key: 'bin', width: 12 },
    { header: 'Regd No', key: 'regdNo', width: 16 },
    { header: 'Job Card No', key: 'jobCardNo', width: 18 },
    { header: 'Fitted Qty', key: 'fittedQty', width: 14 },
    { header: 'Auto Detected Bin', key: 'autoDetectedBin', width: 20 },
    { header: 'Stock Deducted From Bin', key: 'stockDeductedFromBin', width: 24 },
    { header: 'Dealer Code', key: 'dealerCode', width: 14 },
    { header: 'Audit ID', key: 'auditId', width: 24 },
    { header: 'Device', key: 'deviceId', width: 20 },
    { header: 'Entry Mode', key: 'entryMode', width: 18 },
    { header: 'Entry Channel', key: 'entryChannel', width: 16 },
    { header: 'Entry Source', key: 'scanSourceLabel', width: 24 },
    { header: 'Staff', key: 'staffName', width: 18 },
    { header: 'Warnings', key: 'warnings', width: 32 }
  ], data.rawLogRows);
  addSheet(workbook, 'Dealer Backup Data', [
    { header: 'Dealer Name', key: 'dealerName', width: 26 },
    { header: 'Dealer Code', key: 'dealerCode', width: 16 },
    { header: 'Brand', key: 'brand', width: 16 },
    { header: 'Location', key: 'location', width: 20 },
    { header: 'Current Audit ID', key: 'currentAuditId', width: 28 },
    { header: 'Audit Name', key: 'auditName', width: 24 },
    { header: 'Auditor Name', key: 'auditorName', width: 20 },
    { header: 'General Manager', key: 'generalManager', width: 20 },
    { header: 'SPM Name', key: 'spmName', width: 20 }
  ], data.dealerBackupRows);

  return { workbook, data };
}

function mainAuditColumns() {
  return [
    { header: 'PART NUMBER', key: 'partNumber', width: 18 },
    { header: 'PART DESCRIPTION', key: 'partDescription', width: 36 },
    { header: 'PRODUCT CATEGORY', key: 'productCategory', width: 20 },
    { header: 'MRP', key: 'mrp', width: 12, numFmt: '#,##0.00' },
    { header: 'DLC', key: 'dlc', width: 12, numFmt: '#,##0.00' },
    { header: 'LATEST MRP EFFECTIVE DATE', key: 'latestMrpEffectiveDate', width: 24 },
    { header: 'PHYSICAL QTY', key: 'physicalQty', width: 16, numFmt: '#,##0.00' },
    { header: 'FITTED QTY', key: 'fittedQty', width: 14, numFmt: '#,##0.00' },
    { header: 'DAMAGE QTY', key: 'damageQty', width: 14, numFmt: '#,##0.00' },
    { header: 'INWARD QTY', key: 'inwardQty', width: 14, numFmt: '#,##0.00' },
    { header: 'OUTWARD QTY', key: 'outwardQty', width: 14, numFmt: '#,##0.00' },
    { header: 'SYSTEM QTY', key: 'systemQty', width: 16, numFmt: '#,##0.00' },
    { header: 'VARIANCE QTY', key: 'varianceQty', width: 16, numFmt: '#,##0.00' },
    { header: 'ACTUAL STOCK VALUE (DLC)', key: 'actualStockValue', width: 24, numFmt: '#,##0.00' },
    { header: 'DMS STOCK VALUE (DLC)', key: 'dmsStockValue', width: 24, numFmt: '#,##0.00' },
    { header: 'VARIANCE VALUE (DLC)', key: 'varianceStockValue', width: 22, numFmt: '#,##0.00' },
    { header: 'ACTUAL MRP VALUE (REFERENCE)', key: 'actualMrpValue', width: 28, numFmt: '#,##0.00' },
    { header: 'DMS MRP VALUE (REFERENCE)', key: 'dmsMrpValue', width: 28, numFmt: '#,##0.00' },
    { header: 'VARIANCE MRP VALUE (REFERENCE)', key: 'varianceMrpValue', width: 30, numFmt: '#,##0.00' },
    { header: 'INVENTORY RISK STATUS', key: 'inventoryRiskStatus', width: 22 },
    { header: 'ACTION / REMARKS', key: 'actionRemarks', width: 34 },
    { header: 'BIN LOCATIONS', key: 'binLocations', width: 32 }
  ];
}

function mainAuditRows(data) {
  return data.finalRows.map((row) => ({
    partNumber: row.partNumber || row.partNo,
    partDescription: row.partDescription || row.partName,
    productCategory: displayCategory(row.productCategory || ''),
    mrp: row.mrp,
    dlc: row.dlc,
    latestMrpEffectiveDate: row.latestMrpEffectiveDate || '',
    physicalQty: row.physicalQty,
    fittedQty: row.fittedQty || 0,
    damageQty: row.damageQty || 0,
    inwardQty: row.inwardQty || 0,
    outwardQty: row.outwardQty || 0,
    systemQty: row.systemQty,
    varianceQty: row.varianceQty,
    actualStockValue: firstPositiveNumber(row.actualStockValue, row.physicalValueOnDlc, 0),
    dmsStockValue: firstPositiveNumber(row.dmsStockValue, row.systemValueOnDlc, row.systemDlcValue, row.stockValueDlc, row.stockValue, 0),
    varianceStockValue: firstNonZeroNumber(row.varianceStockValue, row.varianceOnDlc, row.differenceDlcValue, 0),
    actualMrpValue: firstPositiveNumber(row.actualMrpValue, row.physicalValueOnMrp, 0),
    dmsMrpValue: firstPositiveNumber(row.dmsMrpValue, row.systemValueOnMrp, 0),
    varianceMrpValue: firstNonZeroNumber(row.varianceMrpValue, row.varianceOnMrp, row.differenceMrpValue, 0),
    inventoryRiskStatus: row.inventoryRiskStatus || row.status || '',
    actionRemarks: row.actionRemarks || row.action || '',
    binLocations: row.binLocations || [row.binLoc1, row.binLoc2, row.binLoc3, row.otherBinLocations, row.binLocation, row.bin].filter(Boolean).join(', ')
  }));
}

function addFormulaSheet(workbook, name, columns, rows) {
  const sheet = workbook.addWorksheet(name.slice(0, 31));
  sheet.columns = columns.map((column) => ({
    header: column.header,
    key: column.key,
    width: column.width || 18
  }));
  rows.forEach((rowData) => {
    const rowNumber = sheet.rowCount + 1;
    const excelRow = {};
    columns.forEach((column) => {
      excelRow[column.key] = column.formula
        ? { formula: column.formula(rowNumber), result: rowData[column.key] }
        : rowData[column.key];
    });
    sheet.addRow(excelRow);
  });
  columns.forEach((column, index) => {
    if (column.numFmt) sheet.getColumn(index + 1).numFmt = column.numFmt;
  });
  applyHeaderStyle(sheet);
  sheet.eachRow((row, rowNumber) => {
    row.height = rowNumber === 1 ? 28 : 21;
    row.eachCell((cell) => {
      cell.alignment = { vertical: 'middle', wrapText: true };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
    });
  });
  return sheet;
}

function addOverviewSheet(workbook, data) {
  const summary = data.summary[0] || {};
  const rows = [
    { metric: 'Generated At', value: summary.generatedAt },
    { metric: 'Dealer Name', value: summary.dealerName },
    { metric: 'Dealer Code', value: summary.dealerCode },
    { metric: 'Audit ID', value: summary.auditId },
    { metric: 'Audit Date From', value: summary.fromDate },
    { metric: 'Audit Date To', value: summary.toDate },
    { metric: 'Category', value: summary.category },
    { metric: 'Part Number', value: summary.partNumber },
    { metric: 'Bin Location', value: summary.binLocation },
    { metric: 'Variance Type', value: summary.varianceType },
    { metric: 'System Qty', value: summary.totalSystemQty },
    { metric: 'Physical Qty', value: summary.totalPhysicalQty },
    { metric: 'System MRP Value', value: summary.totalSystemMrpValue },
    { metric: 'Physical MRP Value', value: summary.totalPhysicalMrpValue },
    { metric: 'Matched Lines', value: summary.matched },
    { metric: 'Short Lines', value: summary.short },
    { metric: 'Excess Lines', value: summary.excess },
    { metric: 'Not Scanned Lines', value: summary.notScanned }
  ];
  return addSheet(workbook, 'Report Overview', [
    { header: 'Metric', key: 'metric', width: 28 },
    { header: 'Value', key: 'value', width: 34 }
  ], rows);
}

function categoryActionRows(rows) {
  const map = new Map();
  rows.forEach((row) => {
    const action = actionForDifference(row.differenceQty);
    const category = reportCategory(row);
    const key = `${category}:${action}`;
    const current = map.get(key) || {
      category,
      action,
      lines: 0,
      varianceMrp: 0,
      varianceDlc: 0
    };
    current.lines += 1;
    current.varianceMrp = money(current.varianceMrp + Number(row.differenceMrpValue || 0));
    current.varianceDlc = money(current.varianceDlc + Number(row.differenceDlcValue || 0));
    map.set(key, current);
  });
  return Array.from(map.values()).sort((a, b) => sortText(a.category, b.category) || sortText(a.action, b.action));
}

function countingRows(data) {
  return data.scans.map((scan) => ({
    username: scan.staffName || '',
    partNo: scan.part,
    location: scan.bin || scan.binLocation || '',
    description: scan.partName || '',
    landedCost: Number(scan.currentCatalogueMRP || 0),
    count: Number(scan.qty || 0),
    finalCount: Number(scan.qty || 0),
    category: reportCategory(scan),
    remark: (scan.warnings || []).length ? (scan.warnings || []).join(', ') : 'OK',
    notInPartMaster: (scan.warnings || []).some((warning) => /not found|unknown|does not exist/i.test(warning)) ? 'Yes' : '',
    dateCreated: scan.timestamp,
    dateModified: scan.updatedAt || '',
    transactedPart: ['OUTWARD', 'FITTED'].includes(scan.type) ? 'Yes' : 'No'
  }));
}

function stockRows(data) {
  return data.openingRows.map((part) => ({
    partNo: part.partNo,
    hsn: part.hsn || '',
    partDescription: part.partDescription || part.partName,
    stockOnHand: Number(part.openingStockQty || 0),
    mrp: Number(part.mrp || 0),
    dlc: Number(part.dlc || 0),
    reserved: Number(part.reservedQty || 0),
    moq: Number(part.moq || 0),
    actualStockOnHand: Number(part.quantity || part.openingStockQty || 0),
    exposeFlag: part.activeStatus === false ? 'N' : 'Y',
    category: displayCategory(part.productCategory || part.category || ''),
    productCategory: displayCategory(part.productCategory || part.category || ''),
    productType: part.productType || '',
    bin: part.bin
  }));
}

function damageRows(data) {
  return data.damageRows.map((scan) => ({
    username: scan.staffName || '',
    partNo: scan.part,
    location: scan.bin || scan.binLocation || '',
    description: scan.partName || '',
    landedCost: Number(scan.currentCatalogueMRP || 0),
    count: Number(scan.qty || 0),
    finalCount: Number(scan.qty || 0),
    value: Number(scanValueRow(scan).finalInventoryValue || 0),
    category: reportCategory(scan),
    remark: 'Damaged',
    dateCreated: scan.timestamp,
    dateModified: scan.updatedAt || ''
  }));
}

function addMainSupportSheets(workbook, data, categoryVarianceData) {
  addOverviewSheet(workbook, data);
  addCategoryWiseVarianceSheet(workbook, categoryVarianceData);
  addFormulaSheet(workbook, 'Non Moving Parts', mainAuditColumns().slice(0, 16), mainAuditRows({ finalRows: data.finalRows.filter((row) => row.systemQty > 0 && row.physicalQty === 0) }));
  addSheet(workbook, 'Bin Location Report', [
    { header: 'Part Number', key: 'partNo', width: 18 },
    { header: 'Part Description', key: 'partName', width: 34 },
    { header: 'Physical Quantity', key: 'physicalQty', width: 18 },
    { header: 'Bin Loc 1', key: 'physicalBin1', width: 16 },
    { header: 'Bin Loc 2', key: 'physicalBin2', width: 16 },
    { header: 'Bin Loc 3', key: 'physicalBin3', width: 16 },
    { header: 'Other Bin Locations', key: 'otherBinLocations', width: 24 },
    { header: 'System Bin Loc 1', key: 'systemBin1', width: 18 },
    { header: 'System Bin Loc 2', key: 'systemBin2', width: 18 },
    { header: 'System Bin Loc 3', key: 'systemBin3', width: 18 }
  ], data.finalRows);
}

function addCompileSupportSheets(workbook, data) {
  addOverviewSheet(workbook, data);
  addSheet(workbook, 'Parts Summary', [
    { header: 'Category', key: 'category', width: 24 },
    { header: 'DMS Stock Value', key: 'systemValue', width: 18 },
    { header: 'DMS Part Lines', key: 'systemLines', width: 16 },
    { header: 'DMS Quantity', key: 'systemQty', width: 16 },
    { header: 'Physical Stock Value', key: 'physicalValue', width: 20 },
    { header: 'Physical Part Lines', key: 'physicalLines', width: 18 },
    { header: 'Physical Quantity', key: 'physicalQty', width: 18 },
    { header: 'Excess Found Value', key: 'excessValue', width: 18 },
    { header: 'Excess Lines', key: 'excessLines', width: 14 },
    { header: 'Short Found Value', key: 'shortValue', width: 18 },
    { header: 'Short Lines', key: 'shortLines', width: 14 }
  ], data.categoryRows.map((row) => ({
    category: row.category,
    systemValue: money(data.finalRows.filter((item) => (item.category || 'Uncategorized') === row.category).reduce((sum, item) => sum + Number(item.systemDlcValue || 0), 0)),
    systemLines: data.finalRows.filter((item) => (item.category || 'Uncategorized') === row.category && Number(item.systemQty || 0) > 0).length,
    systemQty: row.systemQty,
    physicalValue: money(data.finalRows.filter((item) => (item.category || 'Uncategorized') === row.category).reduce((sum, item) => sum + Number(item.physicalDlcValue || 0), 0)),
    physicalLines: data.finalRows.filter((item) => (item.category || 'Uncategorized') === row.category && Number(item.physicalQty || 0) > 0).length,
    physicalQty: row.physicalQty,
    excessValue: money(data.finalRows.filter((item) => (item.category || 'Uncategorized') === row.category && Number(item.differenceDlcValue || 0) > 0).reduce((sum, item) => sum + Number(item.differenceDlcValue || 0), 0)),
    excessLines: row.excess,
    shortValue: money(data.finalRows.filter((item) => (item.category || 'Uncategorized') === row.category && Number(item.differenceDlcValue || 0) < 0).reduce((sum, item) => sum + Number(item.differenceDlcValue || 0), 0)),
    shortLines: row.short
  })));
  addSheet(workbook, 'Counting Data', [
    { header: 'Username', key: 'username', width: 18 },
    { header: 'Part Number', key: 'partNo', width: 18 },
    { header: 'Location', key: 'location', width: 14 },
    { header: 'Description', key: 'description', width: 34 },
    { header: 'Landed Cost', key: 'landedCost', width: 14 },
    { header: 'Count', key: 'count', width: 10 },
    { header: 'Final Count', key: 'finalCount', width: 12 },
    { header: 'Category', key: 'category', width: 18 },
    { header: 'Remark', key: 'remark', width: 26 },
    { header: 'Not In Part Master', key: 'notInPartMaster', width: 18 },
    { header: 'Date Created', key: 'dateCreated', width: 22 },
    { header: 'Date Modified', key: 'dateModified', width: 22 },
    { header: 'Transacted Part', key: 'transactedPart', width: 16 }
  ], countingRows(data));
  addSheet(workbook, 'Stock Data', [
    { header: 'Part Number', key: 'partNo', width: 18 },
    { header: 'HSN', key: 'hsn', width: 12 },
    { header: 'Part Description', key: 'partDescription', width: 34 },
    { header: 'Stock on Hand', key: 'stockOnHand', width: 14 },
    { header: 'MRP', key: 'mrp', width: 12 },
    { header: 'DLC', key: 'dlc', width: 12 },
    { header: 'On Hand Reserved', key: 'reserved', width: 16 },
    { header: 'MOQ', key: 'moq', width: 10 },
    { header: 'Actual Stock on Hand', key: 'actualStockOnHand', width: 18 },
    { header: 'Expose Flag', key: 'exposeFlag', width: 12 },
    { header: 'Category', key: 'category', width: 18 },
    { header: 'Product Type', key: 'productType', width: 18 },
    { header: 'Bin Location', key: 'bin', width: 16 }
  ], stockRows(data));
  addSheet(workbook, 'Damage Report', [
    { header: 'Username', key: 'username', width: 18 },
    { header: 'Part Number', key: 'partNo', width: 18 },
    { header: 'Location', key: 'location', width: 14 },
    { header: 'Description', key: 'description', width: 34 },
    { header: 'Landed Cost', key: 'landedCost', width: 14 },
    { header: 'Count', key: 'count', width: 10 },
    { header: 'Final Count', key: 'finalCount', width: 12 },
    { header: 'Value', key: 'value', width: 14 },
    { header: 'Category', key: 'category', width: 18 },
    { header: 'Remark', key: 'remark', width: 16 },
    { header: 'Date Created', key: 'dateCreated', width: 22 },
    { header: 'Date Modified', key: 'dateModified', width: 22 }
  ], damageRows(data));
}

function masterKey(partNumber, dealerCode = '') {
  return `${normalizePartNumber(partNumber)}::${cleanText(dealerCode).toUpperCase()}`;
}

function masterPartNumber(master = {}) {
  return normalizePartNumber(master.normalizedPartNumber || master.partNo || master.partNumber || master.part);
}

function masterDescription(master = {}) {
  return realReportText(master.partDescription || master.partName || master.name || master.description);
}

function masterCategory(master = {}) {
  return resolveCategoryFromMaster(master);
}

function rowDescription(scan = {}, master = {}) {
  const hasMaster = Boolean(master && (master.partNo || master.partNumber || master.normalizedPartNumber));
  return masterDescription(master) || (hasMaster ? '' : 'Not in Master');
}

function rowCategory(scan = {}, master = {}) {
  return displayCategory(masterCategory(master));
}

function unknownIfBlank(value) {
  return realReportText(value) || 'UNKNOWN';
}

function showFullMasterWithZeroScan(query = {}) {
  return ['1', 'true', 'on', 'yes', 'full-master', 'master'].includes(String(query.showFullMasterWithZeroScan || query.includeFullMaster || query.reportDataMode || '').trim().toLowerCase());
}

function realReportText(value) {
  const text = cleanText(value);
  return /^not\s+in\s+master$/i.test(text) ? '' : text;
}

function masterQty(master = {}) {
  return firstPositiveNumber(master.dmsStock, master.systemQty, master.qty, master.openingStockQty, master.quantity, master.stockOnHand);
}

function enrichScan(scan = {}, master = {}, system = {}) {
  master = master || {};
  system = system || {};
  scan = scanWithSavedAuditPrice(decorateScanValue(scan), master && master.partNumber ? master : null);
  const partNo = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part);
  const hasMaster = Boolean(master && (master.partNo || master.partNumber || master.normalizedPartNumber));
  const hasSystem = Boolean(system && (system.partNo || system.partNumber || system.normalizedPartNumber || system.dmsStock !== undefined || system.systemQty !== undefined));
  const binLocation = scan.binLocation || scan.bin || system.binLocation || system.bin || master.binLocation || master.bin || '';
  const year = hasMaster ? master.manufacturingYear || master.year || '' : '';
  const qty = Number(scan.qty || scan.quantity || 0);
  const partDescription = hasMaster ? unknownIfBlank(rowDescription(scan, master)) : MASTER_NOT_FOUND_LABEL;
  const category = hasMaster ? rowCategory(scan, master) : 'Uncategorized';
  const source = scanSourceLabels(scan);
  const enriched = {
    ...scan,
    scanId: scan.scanId || scan.uniqueScanId || String(scan._id || ''),
    rawUpi: scan.rawUpi || scan.rawScan || scan.rawScanString || '',
    part: partNo,
    partNo,
    partNumber: partNo,
    normalizedPartNumber: partNo,
    partName: partDescription,
    partDescription,
    model: hasMaster ? master.model || '' : '',
    year,
    manufacturingYear: year,
    category,
    productCategory: category,
    bin: binLocation,
    binLocation,
    mrp: Number(scan.currentCatalogueMRP || scan.valuationMRP || 0),
    scanMRP: Number(scan.scanMRP || 0),
    manualMRP: Number(scan.manualMRP || 0),
    valuationMRP: Number(scan.currentCatalogueMRP || scan.valuationMRP || 0),
    valuationSource: scan.valuationSource || '',
    finalInventoryValue: Number(scan.finalInventoryValue || 0),
    currentCatalogueMRP: Number(scan.currentCatalogueMRP || scan.valuationMRP || 0),
    currentCatalogueDLC: Number(scan.currentCatalogueDLC || scan.dlc || 0),
    dlc: Number(scan.currentCatalogueDLC || scan.dlc || 0),
    productGroup: hasMaster ? master.productGroup || master.partGroup || '' : 'UNKNOWN',
    partSubGroup: hasMaster ? master.partSubGroup || master.productSubGroup || '' : 'UNKNOWN',
    qty,
    quantity: qty,
    type: scan.type || scan.scanType || '',
    scanType: scan.scanType || scan.type || '',
    dealerCode: scan.dealerCode || master.dealerCode || '',
    dealerName: scan.dealerName || master.dealerName || '',
    entryMode: source.entryMode,
    entryChannel: source.entryChannel,
    scanSourceLabel: source.scanSourceLabel,
    masterFound: hasMaster,
    dmsQty: hasSystem ? masterQty(system) : 0,
    systemQty: hasSystem ? masterQty(system) : 0
  };
  return enriched;
}

function scanBasedFilter(query = {}) {
  query = normalizeReportQuery(query);
  const filter = inventoryRoute.buildListQuery(query);
  inventoryRoute.applyTestScanMode(filter, 'real');
  if (!query.scanStatus) {
    filter.$and = (filter.$and || []).concat([{
      $or: [
        { scanStatus: { $in: ['ACCEPTED', 'SUPERVISOR_APPROVED', 'OUTWARD_DONE'] } },
        { scanStatus: { $exists: false } },
        { scanStatus: '' },
        { scanStatus: null }
      ]
    }]);
  }
  delete filter.category;
  if (query.type) filter.$or = [{ type: String(query.type).trim().toUpperCase() }, { scanType: String(query.type).trim().toUpperCase() }];
  if (query.partNumber) {
    const part = normalizePartNumber(query.partNumber);
    const partClause = { $or: [{ part: { $regex: escapeRegExp(part), $options: 'i' } }, { partNumber: { $regex: escapeRegExp(part), $options: 'i' } }, { normalizedPartNumber: { $regex: escapeRegExp(part), $options: 'i' } }] };
    filter.$and = (filter.$and || []).concat([partClause]);
  }
  if (query.bin) {
    filter.$and = (filter.$and || []).concat([{ $or: [{ bin: { $regex: escapeRegExp(query.bin), $options: 'i' } }, { binLocation: { $regex: escapeRegExp(query.bin), $options: 'i' } }] }]);
  }
  if (query.model) filter.model = { $regex: escapeRegExp(query.model), $options: 'i' };
  if (query.year) {
    filter.$and = (filter.$and || []).concat([{ $or: [{ year: { $regex: escapeRegExp(query.year), $options: 'i' } }, { manufacturingYear: { $regex: escapeRegExp(query.year), $options: 'i' } }] }]);
  }
  if (query.productGroup) filter.productGroup = { $regex: escapeRegExp(query.productGroup), $options: 'i' };
  if (query.partSubGroup || query.productSubGroup) filter.partSubGroup = { $regex: escapeRegExp(query.partSubGroup || query.productSubGroup), $options: 'i' };
  if (query.dealerName) filter.dealerName = { $regex: escapeRegExp(query.dealerName), $options: 'i' };
  applyReportMetadataFilters(filter, query);
  if (!query.syncStatus) filter.syncStatus = 'synced';
  filter.isDuplicate = { $ne: true };
  filter.isDeleted = { $ne: true };
  filter.deletedAt = null;
  return filter;
}

function partsRefreshScanTypeExpression() {
  return { $toUpper: { $ifNull: ['$scanType', { $ifNull: ['$type', ''] }] } };
}

function partsRefreshPhysicalBinQtyExpression() {
  const qtyValue = { $ifNull: ['$qty', { $ifNull: ['$quantity', 0] }] };
  const qtyAbs = { $abs: qtyValue };
  const typeValue = partsRefreshScanTypeExpression();
  return {
    $switch: {
      branches: [
        { case: { $in: [typeValue, ['INWARD', 'AUDIT']] }, then: qtyAbs },
        { case: { $in: [typeValue, ['OUTWARD', 'FITTED', 'DAMAGE']] }, then: { $multiply: [qtyAbs, -1] } },
        { case: { $eq: [typeValue, 'VERIFICATION'] }, then: 0 }
      ],
      default: qtyAbs
    }
  };
}

function partsRefreshFittedQtyExpression() {
  const qtyValue = { $ifNull: ['$fittedQty', { $ifNull: ['$qty', { $ifNull: ['$quantity', 0] }] }] };
  return {
    $cond: [
      { $eq: [partsRefreshScanTypeExpression(), 'FITTED'] },
      { $abs: qtyValue },
      0
    ]
  };
}

function partsRefreshFittedFieldExpression(field) {
  return {
    $cond: [
      { $eq: [partsRefreshScanTypeExpression(), 'FITTED'] },
      { $ifNull: [`$${field}`, ''] },
      ''
    ]
  };
}

function partsRefreshPhysicalBinExpression() {
  return {
    $cond: [
      { $eq: [partsRefreshScanTypeExpression(), 'FITTED'] },
      '',
      { $ifNull: ['$binLocation', '$bin'] }
    ]
  };
}

async function buildPartsInventoryRefreshRows(query = {}) {
  const filter = scanBasedFilter(query);
  filter.$and = (filter.$and || []).concat([
    { syncStatus: 'synced' },
    { isDuplicate: { $ne: true } },
    { isDeleted: { $ne: true } },
    { deletedAt: null }
  ]);

  const scans = applyMovementCountRules(uniqueReportScans((await Inventory.find(filter).select(REPORT_SCAN_SELECT).sort({ timestamp: 1, createdAt: 1 }).lean()).map(inventoryRoute.publicScan)));
  const groups = new Map();
  scans.forEach((scan) => {
    const partNumber = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part);
    if (!partNumber || /^SYNC/i.test(partNumber)) return;
    const group = groups.get(partNumber) || {
      partNumber,
      physicalBinQty: 0,
      fittedQty: 0,
      bins: new Set(),
      fittedRegdNos: new Set(),
      fittedJobCardNos: new Set()
    };
    group.physicalBinQty += physicalScanQty(scan);
    group.fittedQty += fittedScanQty(scan);
    if (!fittedScanQty(scan)) {
      const scanBin = ['RETURNED_TO_BIN', 'CANCELLED'].includes(fittedStatus(scan))
        ? scan.returnedToBin || scan.stockDeductedFromBin || scan.binLocation || scan.bin
        : scan.binLocation || scan.bin;
      splitAllBins(scanBin).forEach((bin) => group.bins.add(bin));
    }
    const regdNo = cleanText(scan.regdNo);
    const jobCardNo = cleanText(scan.jobCardNo);
    if (fittedScanQty(scan) && regdNo) group.fittedRegdNos.add(regdNo);
    if (fittedScanQty(scan) && jobCardNo) group.fittedJobCardNos.add(jobCardNo);
    groups.set(partNumber, group);
  });

  return Array.from(groups.values())
    .sort((a, b) => sortText(a.partNumber, b.partNumber))
    .map((row) => ({
      partNumber: row.partNumber,
      quantity: Number(row.physicalBinQty || 0) + Number(row.fittedQty || 0),
      qty: Number(row.physicalBinQty || 0) + Number(row.fittedQty || 0),
      physicalBinQty: Number(row.physicalBinQty || 0),
      fittedQty: Number(row.fittedQty || 0),
      totalDealerStockQty: Number(row.physicalBinQty || 0) + Number(row.fittedQty || 0),
      fittedRegdNo: Array.from(row.fittedRegdNos).sort().join(', '),
      fittedJobCardNo: Array.from(row.fittedJobCardNos).sort().join(', '),
      binLocations: Array.from(row.bins).sort()
    }));
}

function partsInventoryRefreshCsv(rows = []) {
  const maxBinCount = Math.max(1, ...rows.map((row) => (row.binLocations || []).length));
  const binHeaders = Array.from({ length: maxBinCount }, (_, index) => `Bin Loc ${index + 1}`);
  const lines = [
    ['Part Number', 'Total Dealer Stock Qty', 'Physical Bin Qty', 'Fitted / Workshop Qty', 'Fitted Regd No', 'Fitted Job Card No', ...binHeaders].map(csvCell).join(',')
  ];
  rows.forEach((row) => {
    const binLocations = row.binLocations || [];
    const binCells = Array.from({ length: maxBinCount }, (_, index) => binLocations[index] || '');
    lines.push([row.partNumber, row.totalDealerStockQty, row.physicalBinQty, row.fittedQty, row.fittedRegdNo, row.fittedJobCardNo, ...binCells].map(csvCell).join(','));
  });
  return `${lines.join('\r\n')}\r\n`;
}

function finalReportCsv(rows = []) {
  const columns = [
    ['Part Number', (row) => row.partNo || row.partNumber || ''],
    ['Part Description', (row) => row.partDescription || row.partName || ''],
    ['Product Category', (row) => displayCategory(row.productCategory || '')],
    ['MRP', (row) => row.mrp || ''],
    ['DLC', (row) => row.dlc || ''],
    ['Latest MRP Effective Date', (row) => row.latestMrpEffectiveDate || ''],
    ['Physical Qty', (row) => row.physicalQty || 0],
    ['Fitted Qty', (row) => row.fittedQty || 0],
    ['Total Dealer Stock Qty', (row) => row.totalDealerStockQty || 0],
    ['Damage Qty', (row) => row.damageQty || 0],
    ['Inward Qty', (row) => row.inwardQty || 0],
    ['Outward Qty', (row) => row.outwardQty || 0],
    ['System Qty', (row) => row.systemQty || 0],
    ['Variance Qty', (row) => (row.varianceQty ?? row.differenceQty ?? row.difference) || 0],
    ['Actual Stock Value (DLC)', (row) => firstPositiveNumber(row.actualStockValue, row.physicalValueOnDlc, '')],
    ['DMS Stock Value (DLC)', (row) => firstPositiveNumber(row.dmsStockValue, row.systemValueOnDlc, row.systemDlcValue, row.stockValueDlc, row.stockValue, '')],
    ['Variance Value (DLC)', (row) => firstNonZeroNumber(row.varianceStockValue, row.varianceOnDlc, row.differenceDlcValue, '')],
    ['Actual MRP Value (Reference)', (row) => firstPositiveNumber(row.actualMrpValue, row.physicalValueOnMrp, '')],
    ['DMS MRP Value (Reference)', (row) => firstPositiveNumber(row.dmsMrpValue, row.systemValueOnMrp, '')],
    ['Variance MRP Value (Reference)', (row) => firstNonZeroNumber(row.varianceMrpValue, row.varianceOnMrp, row.differenceMrpValue, '')],
    ['Inventory Risk Status', (row) => row.inventoryRiskStatus || row.status || ''],
    ['Action / Remarks', (row) => row.actionRemarks || row.action || ''],
    ['Bin Locations', (row) => row.binLocations || [row.binLoc1, row.binLoc2, row.binLoc3, row.otherBinLocations, row.binLocation, row.bin].filter(Boolean).join(', ')]
  ];
  const lines = [columns.map(([header]) => csvCell(header)).join(',')];
  rows.forEach((row) => {
    lines.push(columns.map(([, valueFor]) => csvCell(valueFor(row))).join(','));
  });
  return `${lines.join('\r\n')}\r\n`;
}

function buildAuditRow(group, master = {}, system = {}, priceHistories = []) {
  const first = group.scans[0] || {};
  const scanBreakdown = group.scans.reduce((total, scan) => {
    const type = String(scan.scanType || scan.type || '').toUpperCase();
    const qty = physicalScanQty(scan);
    const absQty = Math.abs(numberValue(scan.qty !== undefined ? scan.qty : scan.quantity, 0));
    if (type === 'INWARD') total.inwardQty += absQty;
    else if (type === 'OUTWARD') total.outwardQty += absQty;
    else if (type === 'FITTED') total.fittedQty += fittedScanQty(scan);
    else if (type === 'DAMAGE') total.damageQty += absQty;
    const user = firstPresent(scan.userName, scan.staffName, scan.loginId, scan.userId) || '';
    if (user) {
      const key = cleanText(user).toUpperCase();
      const item = total.users.get(key) || { name: user, scanCount: 0, totalQty: 0, inwardQty: 0, outwardQty: 0, fittedQty: 0, damageQty: 0 };
      item.scanCount += 1;
      item.totalQty += qty;
      if (type === 'INWARD') item.inwardQty += absQty;
      else if (type === 'OUTWARD') item.outwardQty += absQty;
      else if (type === 'FITTED') item.fittedQty += fittedScanQty(scan);
      else if (type === 'DAMAGE') item.damageQty += absQty;
      total.users.set(key, item);
    }
    return total;
  }, { inwardQty: 0, outwardQty: 0, fittedQty: 0, damageQty: 0, users: new Map() });
  const userWiseScanSummary = Array.from(scanBreakdown.users.values()).map((item) => {
    const parts = [`${item.name}: ${item.scanCount} scans`, `Qty ${money(item.totalQty)}`];
    if (item.inwardQty) parts.push(`Inward ${money(item.inwardQty)}`);
    if (item.outwardQty) parts.push(`Outward ${money(item.outwardQty)}`);
    if (item.fittedQty) parts.push(`Fitted ${money(item.fittedQty)}`);
    if (item.damageQty) parts.push(`Damage ${money(item.damageQty)}`);
    return parts.join(' / ');
  }).join('; ');
  const hasCatalogue = Boolean(master && (master.partNo || master.partNumber || master.normalizedPartNumber));
  const hasSystemStock = Boolean(system && (system.partNo || system.partNumber || system.normalizedPartNumber || system.dmsStock !== undefined || system.systemQty !== undefined || system.openingStockQty !== undefined || system.quantity !== undefined));
  const dmsQty = hasSystemStock ? systemQtyValue(system) : 0;
  const binPhysicalQty = numberValue(group.binPhysicalQty !== undefined ? group.binPhysicalQty : group.qty, 0);
  const fittedQty = numberValue(scanBreakdown.fittedQty, 0);
  const physicalQty = binPhysicalQty;
  const totalDealerStockQty = Math.max(0, physicalQty + fittedQty);
  const auditedQty = physicalQty;
  const diffQty = totalDealerStockQty - dmsQty;
  const valueSummary = rowValueSummary(group.scans, hasCatalogue ? master : {});
  const auditPrice = auditPartPrice(group.scans, system, hasCatalogue ? master : null);
  const pricing = resolvePartPricing({
    partNumber: group.partNo,
    partMasterPrice: auditPrice,
    actualQty: totalDealerStockQty,
    dmsQty
  });
  const mrp = pricing.mrp;
  const dlc = pricing.dlc;
  const physicalValueOnMrp = pricing.actualMrpValue;
  const systemValueOnMrp = pricing.dmsMrpValue;
  const varianceValueOnMrp = pricing.varianceMrpValue;
  const physicalBins = binDisplayWithFitted(group.scans);
  const systemBins = splitBins((system && (system.binLocation || system.bin)) || master.binLocation || master.bin || '');
  const partDescription = hasCatalogue ? unknownIfBlank(pricing.partDescription || master.partDescription || master.partName || '') : (system.partDescription || MASTER_NOT_FOUND_LABEL);
  const category = displayCategory(pricing.productCategory || master.productCategory || master.category || '');
  const fitted = fittedDetails(group.scans);
  const status = partwiseStatus({ mrp, physicalQty, fittedQty, systemQty: dmsQty });
  const actionRemarks = inventoryRiskAction(status);
  const row = {
    partNo: group.partNo,
    partNumber: group.partNo,
    partName: partDescription,
    partDescription,
    model: pricing.model || (hasCatalogue ? master.model || '' : ''),
    year: pricing.year || (hasCatalogue ? master.manufacturingYear || master.year || '' : ''),
    manufacturingYear: pricing.manufacturingYear || (hasCatalogue ? master.manufacturingYear || master.year || '' : ''),
    category,
    productCategory: category,
    bin: physicalBins.bin1 || '',
    binLocation: physicalBins.bin1 || '',
    mrp,
    scanUPIMRP: valueSummary.scanUPIMRP,
    currentCatalogueMRP: pricing.mrp,
    averageScannedMRP: valueSummary.averageScannedMRP,
    minScannedMRP: valueSummary.minScannedMRP,
    maxScannedMRP: valueSummary.maxScannedMRP,
    totalScanValue: valueSummary.totalScanValue,
    totalManualValue: valueSummary.totalManualValue,
    finalInventoryValue: pricing.actualStockValue,
    pricePeriod: valueSummary.pricePeriod,
    latestMrpEffectiveDate: masterPriceDateText(master),
    dlc,
    productGroup: pricing.productGroup || (hasCatalogue ? master.productGroup || '' : 'UNKNOWN'),
    partSubGroup: pricing.partSubGroup || (hasCatalogue ? master.partSubGroup || master.productSubGroup || '' : 'UNKNOWN'),
    dmsQty,
    uploadedStockPresent: hasSystemStock,
    systemQty: dmsQty,
    physicalQty,
    binPhysicalQty,
    physicalBinQty: binPhysicalQty,
    fittedWorkshopQty: fittedQty,
    totalDealerStockQty,
    actualAuditQty: auditedQty,
    finalAuditQty: auditedQty,
    shortQty: Math.max(dmsQty - totalDealerStockQty, 0),
    excessQty: Math.max(totalDealerStockQty - dmsQty, 0),
    netDifference: diffQty,
    scanCount: group.scans.length,
    countedQty: group.scans.filter((scan) => scan.type !== 'DAMAGE' && scan.scanType !== 'DAMAGE').reduce((sum, scan) => sum + Number(scan.qty || 0), 0),
    manualQty: valueSummary.manualQty,
    inwardQty: scanBreakdown.inwardQty,
    outwardQty: scanBreakdown.outwardQty,
    fittedQty,
    regdNo: fitted.fittedRegdNo,
    jobCardNo: fitted.fittedJobCardNo,
    fittedRegdNo: fitted.fittedRegdNo,
    fittedJobCardNo: fitted.fittedJobCardNo,
    fittedStatus: scanBreakdown.fittedQty > 0 ? 'Fitted' : 'Not Fitted',
    damageQty: scanBreakdown.damageQty,
    totalAuditQty: auditedQty,
    reservedQty: Number((system && system.reservedQty) || master.reservedQty || 0),
    physicalBin1: physicalBins.bin1,
    physicalBin2: physicalBins.bin2,
    physicalBin3: physicalBins.bin3,
    otherBinLocations: physicalBins.otherBins,
    systemBin1: systemBins[0],
    systemBin2: systemBins[1],
    systemBin3: systemBins[2],
    systemMrpValue: systemValueOnMrp,
    physicalMrpValue: physicalValueOnMrp,
    actualStockValue: pricing.actualStockValue,
    dmsStockValue: pricing.dmsStockValue,
    varianceStockValue: pricing.varianceStockValue,
    actualMrpValue: pricing.actualMrpValue,
    dmsMrpValue: pricing.dmsMrpValue,
    varianceMrpValue: pricing.varianceMrpValue,
    systemValueOnMrp,
    physicalValueOnMrp,
    physicalStockValue: money(physicalQty * dlc),
    totalDealerStockValue: pricing.actualStockValue,
    systemDlcValue: pricing.dmsStockValue,
    physicalDlcValue: pricing.actualStockValue,
    systemValueOnDlc: pricing.dmsStockValue,
    physicalValueOnDlc: pricing.actualStockValue,
    differenceQty: diffQty,
    varianceQty: diffQty,
    varianceValue: pricing.varianceStockValue,
    varianceValueOnMrp,
    varianceOnMrp: varianceValueOnMrp,
    differenceMrpValue: varianceValueOnMrp,
    differenceDlcValue: pricing.varianceStockValue,
    varianceOnDlc: pricing.varianceStockValue,
    pricingStatus: pricing.pricingStatus,
    pricingSource: pricing.pricingSource,
    mrpResolution: pricing.mrpResolution,
    dlcResolution: pricing.dlcResolution,
    valuationDate: pricing.valuationDate,
    mrpPriceDate: pricing.mrpPriceDate,
    dlcPriceDate: pricing.dlcPriceDate,
    pricingWarnings: pricing.pricingWarnings,
    warnings: pricing.warnings,
    missingMrp: pricing.missingMrp,
    missingDlc: pricing.missingDlc,
    hasValidMrp: pricing.hasValidMrp,
    hasValidDlc: pricing.hasValidDlc,
    inventoryRiskStatus: status,
    actionRemarks,
    action: actionRemarks,
    status,
    scanType: Array.from(new Set(group.scans.map((scan) => scan.scanType || scan.type).filter(Boolean))).join(', '),
    dealer: first.dealerName || first.dealerCode || '',
    dealerCode: first.dealerCode || '',
    dealerName: first.dealerName || '',
    userWiseScanSummary,
    userAuditTrail: Array.from(scanBreakdown.users.values()).map((item) => item.name).join(', '),
    lastScanTime: group.lastScanTime,
    rawScanProof: group.scans.map((scan) => scan.rawUpi || scan.rawScan).filter(Boolean).slice(0, 5).join(' | ')
  };
  return row;
}

function binWiseRowsFromScans(scans = [], finalRows = []) {
  const finalByPartDealer = new Map(finalRows.map((row) => [
    `${normalizePartNumber(row.partNumber || row.partNo)}::${cleanText(row.dealerCode).toUpperCase()}`,
    row
  ]));
  const groups = new Map();
  scans.forEach((scan) => {
    if (fittedScanQty(scan)) return;
    const partNumber = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part);
    const dealerCode = cleanText(scan.dealerCode).toUpperCase();
    const bin = cleanText(['RETURNED_TO_BIN', 'CANCELLED'].includes(fittedStatus(scan)) ? scan.returnedToBin || scan.stockDeductedFromBin || scan.binLocation || scan.bin : scan.binLocation || scan.bin || scan.location).toUpperCase();
    if (!partNumber || !bin) return;
    const key = `${bin}::${partNumber}::${dealerCode}`;
    const group = groups.get(key) || { bin, partNumber, dealerCode, scans: [], physicalQty: 0, lastScanTime: scan.timestamp };
    const qty = physicalScanQty(scan);
    group.scans.push({ ...scan, qty });
    group.physicalQty += qty;
    if (new Date(scan.timestamp) > new Date(group.lastScanTime || 0)) group.lastScanTime = scan.timestamp;
    groups.set(key, group);
  });
  return Array.from(groups.values()).map((group) => {
    const finalRow = finalByPartDealer.get(`${group.partNumber}::${group.dealerCode}`) || {};
    const first = group.scans[0] || {};
    const mrp = Number(finalRow.mrp ?? first.currentCatalogueMRP ?? first.valuationMRP ?? 0);
    const dlc = Number(finalRow.dlc ?? first.currentCatalogueDLC ?? first.dlc ?? 0);
    const finalInventoryValue = money(group.physicalQty * dlc);
    const mrpValueReference = money(group.physicalQty * mrp);
    return {
      bin: group.bin,
      binLocation: group.bin,
      partNumber: group.partNumber,
      partDescription: finalRow.partDescription || finalRow.partName || first.partDescription || first.partName || '',
      model: finalRow.model || first.model || '',
      manufacturingYear: finalRow.manufacturingYear || finalRow.year || first.manufacturingYear || first.year || '',
      year: finalRow.manufacturingYear || finalRow.year || first.manufacturingYear || first.year || '',
      productCategory: displayCategory(finalRow.productCategory || finalRow.category || ''),
      category: displayCategory(finalRow.productCategory || finalRow.category || ''),
      mrp,
      mrpValueReference,
      totalMrpValue: mrpValueReference,
      dlc,
      finalInventoryValue,
      totalDlcValue: finalInventoryValue,
      productGroup: finalRow.productGroup || first.productGroup || '',
      partSubGroup: finalRow.partSubGroup || first.partSubGroup || '',
      systemQty: finalRow.systemQty ?? finalRow.dmsQty ?? 0,
      physicalQty: group.physicalQty,
      physicalBinQty: group.physicalQty,
      actualAuditQty: group.physicalQty,
      fittedQty: 0,
      regdNo: '',
      jobCardNo: '',
      fittedRegdNo: '',
      fittedJobCardNo: '',
      fittedStatus: 'Not Fitted',
      partLevelPhysicalQty: finalRow.physicalQty ?? group.physicalQty,
      partLevelActualAuditQty: finalRow.actualAuditQty ?? finalRow.physicalQty ?? group.physicalQty,
      differenceQty: finalRow.differenceQty ?? finalRow.netDifference ?? '',
      status: finalRow.status || '',
      qty: group.physicalQty,
      dealer: finalRow.dealer || first.dealerName || group.dealerCode,
      dealerCode: group.dealerCode,
      lastScanTime: group.lastScanTime
    };
  }).sort((a, b) => sortText(a.bin, b.bin) || sortText(a.partNumber, b.partNumber));
}

async function enrichScanUsers(scans = []) {
  const deviceIds = Array.from(new Set(scans.map((scan) => String(scan.deviceId || '').trim()).filter(Boolean)));
  const devices = deviceIds.length ? await Device.find({ deviceId: { $in: deviceIds } }).lean() : [];
  const deviceById = new Map(devices.map((device) => [String(device.deviceId || '').trim(), device]));
  const userKeys = Array.from(new Set(scans.flatMap((scan) => {
    const device = deviceById.get(String(scan.deviceId || '').trim()) || {};
    return [
    scan.userId,
    scan.loginId,
    scan.userName,
      scan.staffName,
      device.userId,
      device.loginId,
      device.userName,
      device.staffName
    ];
  }).map((value) => String(value || '').trim()).filter(Boolean)));
  const users = userKeys.length ? await User.find({
    $or: [
      { _id: { $in: userKeys.filter((value) => /^[a-f\d]{24}$/i.test(value)) } },
      { username: { $in: userKeys } },
      { email: { $in: userKeys } },
      { name: { $in: userKeys } }
    ]
  }).lean() : [];
  const byKey = new Map();
  users.forEach((user) => {
    [user._id, user.username, user.email, user.name].forEach((key) => {
      const text = String(key || '').trim();
      if (text) byKey.set(text, user);
    });
  });
  return scans.map((scan) => {
    const device = deviceById.get(String(scan.deviceId || '').trim()) || {};
    const user = byKey.get(String(scan.userId || '').trim())
      || byKey.get(String(scan.loginId || '').trim())
      || byKey.get(String(scan.userName || '').trim())
      || byKey.get(String(scan.staffName || '').trim())
      || byKey.get(String(device.userId || '').trim())
      || byKey.get(String(device.loginId || '').trim())
      || byKey.get(String(device.userName || '').trim())
      || byKey.get(String(device.staffName || '').trim());
    if (!user && !device.userId && !device.loginId && !device.userName && !device.role) return scan;
    return {
      ...scan,
      userId: scan.userId || (user ? String(user._id || '') : '') || device.userId || device.loginId || '',
      loginId: scan.loginId || (user ? user.username || user.email || '' : '') || device.loginId || '',
      userName: scan.userName || (user ? user.name || user.username || '' : '') || device.userName || device.staffName || device.loginId || '',
      staffName: scan.staffName || (user ? user.name || user.username || '' : '') || device.staffName || device.userName || '',
      role: scan.role || (user ? user.role || '' : '') || device.role || ''
    };
  });
}

async function buildReportData(query = {}) {
  query = normalizeReportQuery(query);
  if (isAggregationReport(query.reportType)) {
    const error = new Error(`Report type "${query.reportType}" must use its dedicated aggregation builder.`);
    error.statusCode = 400;
    throw error;
  }
  const scanLimit = Math.min(5000, Math.max(0, Number.parseInt(query._scanLimit || query.scanLimit || '0', 10) || 0));
  const scanSkip = Math.max(0, Number.parseInt(query._scanSkip || query.scanSkip || '0', 10) || 0);
  const dealerStockFilter = query.dealerCode
    ? { dealerCode: query.dealerCode, ...(query.auditId ? { auditId: query.auditId } : {}) }
    : { _id: null };
  const scanQuery = Inventory.find(scanBasedFilter(query)).select(REPORT_SCAN_SELECT).sort({ timestamp: -1, createdAt: -1 });
  if (scanSkip) scanQuery.skip(scanSkip);
  if (scanLimit) scanQuery.limit(scanLimit);
  let [rawScans, dealers, audits, dealerStockRows] = await Promise.all([
    scanQuery.lean(),
    Dealer.find({}).sort({ dealerName: 1 }).lean(),
    Audit.find({}).sort({ createdAt: -1 }).lean(),
    DealerStock.find(dealerStockFilter).lean()
  ]);
  const rawScanCountBeforeDedupe = rawScans.length;
  rawScans = applyMovementCountRules(uniqueReportScans(rawScans.map(inventoryRoute.publicScan)))
    .sort((a, b) => new Date(b.timestamp || b.createdAt || 0) - new Date(a.timestamp || a.createdAt || 0));
  const mergedDuplicateScanRows = rawScanCountBeforeDedupe - rawScans.length;
  dealerStockRows = aggregateDealerStockRows(dealerStockRows);
  rawScans = await enrichScanUsers(rawScans);
  const realScansForLookup = rawScans.filter((scan) => !/^SYNC/i.test(normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part)));
  const partNumbers = Array.from(new Set([...realScansForLookup, ...dealerStockRows]
    .map(row => normalizePartNumber(row.normalizedPartNumber || row.partNumber || row.partNo || row.part)).filter(Boolean)));
  const priceByPart = partNumbers.length
    ? await getPricesFromPartMaster(partNumbers, query.dealerCode)
    : new Map();
  const masters = Array.from(priceByPart.values());
  const masterByDealer = new Map();
  const masterByPart = new Map();
  masters.forEach((master) => {
    const partNo = masterPartNumber(master);
    const dealerCode = cleanText(master.dealerCode).toUpperCase();
    if (partNo && dealerCode) masterByDealer.set(masterKey(partNo, dealerCode), master);
    if (partNo && !masterByPart.has(partNo)) masterByPart.set(partNo, master);
  });
  const systemByPart = new Map();
  dealerStockRows.forEach((stock) => {
    const partNo = masterPartNumber(stock);
    if (!partNo) return;
    systemByPart.set(partNo, {
      ...stock,
      dmsStock: firstPositiveNumber(stock.dmsStock, stock.systemQty),
      systemQty: firstPositiveNumber(stock.systemQty, stock.dmsStock)
    });
  });
  let scans = rawScans.map((scan) => {
    const partNo = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part);
    const dealerCode = cleanText(scan.dealerCode).toUpperCase();
    return enrichScan(
      scan,
      masterByDealer.get(masterKey(partNo, dealerCode)) || masterByPart.get(partNo) || null,
      systemByPart.get(partNo) || null
    );
  });
  const matchedCount = scans.filter((scan) => scan.masterFound).length;
  if (query.category) scans = scans.filter((scan) => new RegExp(escapeRegExp(query.category), 'i').test(scan.category || ''));
  const scanTotalsSummary = reportTotals(scans);

  const groupMap = new Map();
  scans.forEach((scan) => {
    const key = `${scan.normalizedPartNumber}::${scan.dealerCode || ''}`;
    const group = groupMap.get(key) || { partNo: scan.normalizedPartNumber, dealerCode: scan.dealerCode || '', scans: [], qty: 0, binPhysicalQty: 0, masterFound: false, lastScanTime: scan.timestamp };
    group.scans.push(scan);
    group.qty += physicalScanQty(scan);
    group.binPhysicalQty += binPhysicalScanQty(scan);
    group.masterFound = group.masterFound || scan.masterFound;
    if (new Date(scan.timestamp) > new Date(group.lastScanTime || 0)) group.lastScanTime = scan.timestamp;
    groupMap.set(key, group);
  });
  // Uploaded stock is independent of scans, including every unscanned DMS part.
  dealerStockRows.forEach(stock => {
    const partNo = masterPartNumber(stock);
    const dealerCode = cleanText(stock.dealerCode).toUpperCase();
    const key = `${partNo}::${dealerCode}`;
    if (partNo && !groupMap.has(key)) groupMap.set(key, { partNo, dealerCode, scans: [], qty: 0, binPhysicalQty: 0 });
  });
  const allFinalRows = Array.from(groupMap.values()).map((group) => buildAuditRow(
    group,
    masterByDealer.get(masterKey(group.partNo, group.dealerCode)) || masterByPart.get(group.partNo) || {},
    systemByPart.get(group.partNo) || {}
  )).sort((a, b) => sortText(a.partNo, b.partNo));
  const scopedFinalRows = allFinalRows.filter(row => {
    if (!stockSummaryRowMatchesFilters(row, query)) return false;
    if (query.partNumber && !normalizePartNumber(row.partNumber || row.partNo).includes(normalizePartNumber(query.partNumber))) return false;
    if (query.bin || query.binLocation) {
      const bin = new RegExp(escapeRegExp(query.bin || query.binLocation), 'i');
      if (![row.bin, row.binLocation, row.binLoc1, row.binLoc2, row.binLoc3, row.systemBinLoc1, row.systemBinLoc2, row.systemBinLoc3, row.binLocations].some(value => bin.test(value || ''))) return false;
    }
    return true;
  });
  const finalRows = applyVarianceFilter(scopedFinalRows, query.varianceType);
  const valuationSummary = summarizeAuditValuation(finalRows, { stockUploadPresent: dealerStockRows.length > 0 });

  const categoryMap = new Map();
  finalRows.forEach((row) => {
    const key = reportCategory(row);
    const item = categoryMap.get(key) || { category: key, systemQty: 0, physicalQty: 0, differenceQty: 0, differenceMrpValue: 0, differenceDlcValue: 0, matched: 0, short: 0, excess: 0 };
    item.systemQty += row.systemQty;
    item.physicalQty += row.physicalQty;
    item.differenceQty += row.differenceQty;
    item.differenceMrpValue = money(item.differenceMrpValue + row.differenceMrpValue);
    item.differenceDlcValue = money(item.differenceDlcValue + row.differenceDlcValue);
    if (['Matched', 'Inventory Matched'].includes(row.status)) item.matched += 1;
    if (row.status === 'Short') item.short += 1;
    if (row.status === 'Excess' || row.status === 'Extra Part') item.excess += 1;
    categoryMap.set(key, item);
  });
  const selectedDealer = query.dealerCode ? dealers.find((dealer) => dealer.dealerCode === String(query.dealerCode).trim().toUpperCase()) : null;
  const selectedAudit = query.auditId ? audits.find((audit) => audit.auditId === String(query.auditId).trim()) : null;
  const summary = [{ generatedAt: formatIstDateTime(new Date()), dealerName: query.dealerName || (selectedDealer ? selectedDealer.dealerName : 'All'), dealerCode: query.dealerCode || 'All', auditId: query.auditId || 'All', fromDate: query.from || '', toDate: query.to || '', category: query.category || 'All', partNumber: query.partNumber || 'All', binLocation: query.bin || 'All', varianceType: query.varianceType || 'All', scanType: query.type || 'All', totalMasterParts: masters.length, totalScans: scanTotalsSummary.scanRows, scanRows: scanTotalsSummary.scanRows, partsScanned: scanTotalsSummary.partsScanned, totalQuantity: scanTotalsSummary.totalQuantity, uniqueParts: scanTotalsSummary.uniqueParts, visibleRows: finalRows.length, duplicateCount: scanTotalsSummary.duplicateCount, unknownPartsCount: Math.max(0, realScansForLookup.length - matchedCount), inwardCount: scanTotalsSummary.inwardCount, outwardCount: scanTotalsSummary.outwardCount, netAvailableCount: scanTotalsSummary.netAvailableCount, mergedDuplicateScanRows, totalSystemQty: finalRows.reduce((sum, row) => sum + row.systemQty, 0), totalPhysicalQty: finalRows.reduce((sum, row) => sum + row.physicalQty, 0), totalSystemMrpValue: money(finalRows.reduce((sum, row) => sum + row.systemMrpValue, 0)), totalPhysicalMrpValue: money(finalRows.reduce((sum, row) => sum + row.physicalMrpValue, 0)), matched: finalRows.filter((row) => ['Matched', 'Inventory Matched'].includes(row.status)).length, short: finalRows.filter((row) => row.status === 'Short').length, excess: finalRows.filter((row) => row.status === 'Excess' || row.status === 'Extra Part').length, notScanned: 0 }];
  const reportValuationTotals = stockValuationTotals(finalRows);
  Object.assign(summary[0], {
    totalActualStockValue: reportValuationTotals.actualDlcTotal,
    totalDmsStockValue: reportValuationTotals.dmsDlcTotal,
    totalActualMrpValue: reportValuationTotals.actualMrpTotal,
    totalDmsMrpValue: reportValuationTotals.dmsMrpTotal,
    valuationBasis: 'DLC'
  });

  const rawLogRows = scans.map((scan) => {
    const valueRow = scanValueRow(scan);
    const dlc = Number(scan.currentCatalogueDLC || scan.dlc || 0);
    return {
      time: scan.timestamp,
      rawScan: scan.rawScan || scan.rawScanString || scan.rawUpi || '',
      partNumber: scan.partNumber || scan.part,
      partDescription: scan.partDescription || scan.partName,
      model: scan.model || '',
      manufacturingYear: scan.manufacturingYear || scan.year || '',
      productCategory: displayCategory(scan.productCategory || scan.category || ''),
      mrp: Number(scan.currentCatalogueMRP || valueRow.valuationMRP || 0),
      mrpValueReference: Number(valueRow.finalInventoryValue || 0),
      dlc,
      finalInventoryValue: money(physicalScanQty(scan) * dlc),
      qty: scan.qty,
      type: scan.scanType || scan.type,
      bin: fittedScanQty(scan) ? 'FITTED - VEHICLE' : (scan.binLocation || scan.bin),
      dealerCode: scan.dealerCode,
      auditId: scan.auditId,
      userId: scan.userId || scan.loginId || '',
      userName: scan.userName || scan.staffName || scan.loginId || '',
      role: scan.role || '',
      deviceId: scan.deviceId,
      entryMode: scan.entryMode,
      entryChannel: scan.entryChannel,
      scanSourceLabel: scan.scanSourceLabel,
      staffName: scan.staffName,
      regdNo: scan.regdNo || '',
      jobCardNo: scan.jobCardNo || '',
      fittedQty: fittedScanQty(scan),
      fittedStatus: (scan.scanType || scan.type) === 'FITTED' || scan.isFitted ? fittedStatus(scan) : scan.fittedStatus || 'Not Fitted',
      autoDetectedBin: scan.autoDetectedBin ? 'Yes' : 'No',
      stockDeductedFromBin: scan.stockDeductedFromBin || '',
      warnings: (scan.warnings || []).join(', ')
    };
  });

  return {
    filters: query,
    summary,
    selectedDealer,
    selectedAudit,
    valuationSummary,
    priceExceptions: valuationSummary.priceExceptions,
    allFinalRows,
    finalRows,
    categoryRows: Array.from(categoryMap.values()).sort((a, b) => sortText(a.category, b.category)),
    scans,
    damageRows: scans.filter((scan) => scan.type === 'DAMAGE' || scan.scanType === 'DAMAGE'),
    openingRows: finalRows,
    oilRows: finalRows.filter((row) => /oil|lube|lubricant/i.test(row.category || row.partDescription || row.partName)),
    accessoryRows: finalRows.filter((row) => /accessor/i.test(row.category || row.partDescription || row.partName)),
    nonMovingRows: [],
    highValueNonMovingRows: [],
    binRows: binWiseRowsFromScans(scans, finalRows),
    rawLogRows,
    dealerBackupRows: dealers.map((dealer) => ({
      dealerName: dealer.dealerName,
      dealerCode: dealer.dealerCode,
      brand: dealer.brand,
      location: dealer.location,
      currentAuditId: dealer.currentAuditId,
      auditName: dealer.auditName,
      auditorName: dealer.auditorName,
      generalManager: dealer.generalManager,
      spmName: dealer.spmName
    })),
    dealers,
    audits
  };
}

function partwiseInventoryAuditColumns() {
  return [
    ['Part Number', 'partNumber'], ['Part Description', 'partDescription'], ['Bin Location', 'binLocations'],
    ['System Stock Qty', 'systemStockDisplay'], ['Total Inward Scanned Qty', 'actualInwardScannedQty'],
    ['Outward Qty', 'outwardDeductionQty'], ['Fitted Qty', 'fittedQty'], ['Damage Qty', 'damageDeductionQty'],
    ['Current Physical Qty', 'physicalQty'], ['DLC', 'dlc'],
    ['Current Physical Value (DLC)', 'currentPhysicalStockValueDlc'], ['Variance Qty', 'varianceDisplay'],
    ['Reconciliation Status', 'reconciliationStatus'], ['Last Scan (IST)', 'lastScanTime'],
    ['Source', 'compactScanSources'], ['User', 'compactUsers'], ['History', 'transactionHistory']
  ].map(([header, key]) => ({ header, key, width: /Description|Tracking/.test(header) ? 40 : 24,
    ...(/Qty|^DLC$|Value/.test(header) ? { numFmt: '#,##0.00' } : {}) }));
}


function firstPresent(...values) {
  return values.find((value) => value !== undefined && value !== null && cleanText(value) !== '');
}

function systemQtyValue(master = {}) {
  return firstPositiveNumber(master.dmsStock, master.systemQty, master.openingStockQty, master.quantity, master.qty, master.stockOnHand);
}

function reservedQtyValue(master = {}) {
  return firstPositiveNumber(master.reservedQty, master.onHandReserved, master.reserved, master.reserveQty);
}

function scanDetailsForPartwise(scans = []) {
  const details = scans.slice(0, 10).map((scan) => {
    const type = actionForScan(scan) || displayAction(scan.scanType || scan.type) || cleanText(scan.scanType || scan.type) || 'Scan';
    const qty = money(Math.abs(numberValue(scan.qty !== undefined ? scan.qty : scan.quantity, 0)));
    const bin = cleanText(scan.binLocation || scan.bin || scan.location);
    const user = firstPresent(scan.userName, scan.staffName, scan.loginId, scan.userId);
    const device = firstPresent(scan.deviceName, scan.deviceId);
    const raw = cleanText(scan.rawUpi || scan.rawScan || scan.rawScanString);
    const regdNo = cleanText(scan.regdNo);
    const jobCardNo = cleanText(scan.jobCardNo);
    const stockDeductedFromBin = cleanText(scan.stockDeductedFromBin);
    const time = scan.timestamp ? new Date(scan.timestamp) : null;
    const timeText = time && !Number.isNaN(time.getTime()) ? formatIstDateTime(time) : cleanText(scan.timestamp);
    const parts = [`${type} Qty ${qty}`];
    if (bin) parts.push(`Bin ${bin}`);
    if (user) parts.push(`User ${user}`);
    if (device) parts.push(`Device ${device}`);
    if (regdNo) parts.push(`Regd ${regdNo}`);
    if (jobCardNo) parts.push(`Job Card ${jobCardNo}`);
    if (stockDeductedFromBin) parts.push(`Stock Bin ${stockDeductedFromBin}`);
    if (timeText) parts.push(`Time ${timeText}`);
    if (raw) parts.push(`Raw ${raw}`);
    return parts.join(', ');
  });
  if (scans.length > 10) details.push(`+${scans.length - 10} more scan(s)`);
  return details.join(' ; ');
}

function partwiseRowFrom(partNo, group = {}, catalogue = {}, system = {}, priceHistories = []) {
  const scans = group.scans || [];
  const firstScan = scans[0] || {};
  const hasCatalogue = Boolean(catalogue && (catalogue.partNo || catalogue.partNumber || catalogue.normalizedPartNumber));
  const hasSystemStock = Boolean(system && (system.partNo || system.partNumber || system.normalizedPartNumber));
  const valueSummary = rowValueSummary(scans, hasCatalogue ? catalogue : {}, priceHistories);
  const auditTypes = new Set(['AUDIT']);
  const userSummary = new Map();
  const breakdown = scans.reduce((total, scan) => {
    const type = cleanText(scan.scanType || scan.type).toUpperCase();
    const qty = physicalScanQty(scan);
    const absQty = Math.abs(numberValue(scan.qty !== undefined ? scan.qty : scan.quantity, 0));
    const action = auditTypes.has(type) ? 'Audit' : displayAction(type) || type || 'Scan';
    if (auditTypes.has(type)) {
      total.auditQty += absQty;
    }
    else if (type === 'INWARD') total.inwardQty += qty;
    else if (type === 'OUTWARD') total.outwardQty += qty;
    else if (type === 'FITTED') total.fittedQty += fittedScanQty(scan);
    else if (type === 'DAMAGE') total.damageQty += qty;
    const user = firstPresent(scan.userName, scan.staffName, scan.loginId, scan.userId) || 'UNKNOWN';
    const userKey = cleanText(user).toUpperCase();
    const userItem = userSummary.get(userKey) || { name: user, scanCount: 0, totalQty: 0, auditQty: 0, inwardQty: 0, outwardQty: 0, fittedQty: 0, damageQty: 0 };
    userItem.scanCount += 1;
    userItem.totalQty += qty;
    if (action === 'Audit' || action === 'Inventory Matched') {
      userItem.auditQty += absQty;
    }
    else if (action === 'Inward') userItem.inwardQty += qty;
    else if (action === 'Outward') userItem.outwardQty += qty;
    else if (action === 'Fitted' && type === 'FITTED') userItem.fittedQty += fittedScanQty(scan);
    else if (action === 'Damage') userItem.damageQty += qty;
    userSummary.set(userKey, userItem);
    return total;
  }, { auditQty: 0, inwardQty: 0, outwardQty: 0, fittedQty: 0, damageQty: 0 });
  const fittedQty = numberValue(breakdown.fittedQty, 0);
  const historicalInward = summarizeHistoricalInwardLedger(scans);
  const binPhysicalQty = numberValue(group.binPhysicalQty !== undefined ? group.binPhysicalQty : group.physicalQty, 0);
  const physicalQty = binPhysicalQty;
  const totalDealerStockQty = Math.max(0, physicalQty + fittedQty);
  const auditCount = group.auditCount || { auditCountedQty: 0, dlcSnapshot: 0, countedAt: null, bins: [] };
  const movementCounts = movementAfterCount(auditCount, scans);
  const auditCountedQty = numberValue(auditCount.auditCountedQty, 0);
  const auditedQty = physicalQty;
  const systemQty = hasSystemStock ? systemQtyValue(system) : 0;
  const pricing = resolvePartPricing({
    partNumber: partNo,
    partMasterPrice: auditPartPrice(scans, system, catalogue || null),
    actualQty: totalDealerStockQty,
    dmsQty: systemQty
  });
  const mrp = pricing.mrp;
  const dlc = pricing.dlc;
  const finalAvailableQty = systemQty;
  const varianceQty = totalDealerStockQty - finalAvailableQty;
  const shortQty = Math.max(finalAvailableQty - totalDealerStockQty, 0);
  const excessQty = Math.max(totalDealerStockQty - finalAvailableQty, 0);
  const physicalValueOnMrp = pricing.actualMrpValue;
  const systemValueOnMrp = pricing.dmsMrpValue;
  const varianceValueOnMrp = pricing.varianceMrpValue;
  const physicalBins = binDisplayWithFitted(scans);
  const fitted = fittedDetails(scans);
  const status = partwiseStatus({ mrp, physicalQty, fittedQty, systemQty });
  const action = partwiseAction(varianceQty, hasSystemStock, physicalQty, status);
  const scanTypes = Array.from(new Set(scans.map((scan) => actionForScan(scan) || displayAction(scan.scanType || scan.type) || cleanText(scan.scanType || scan.type)).filter(Boolean)));
  const userAuditTrail = Array.from(new Set(scans.map((scan) => firstPresent(scan.userName, scan.staffName, scan.loginId, scan.userId)).filter(Boolean))).join(', ');
  const userWiseScanSummary = Array.from(userSummary.values()).map((item) => {
    const parts = [`${item.name}: ${item.scanCount} scans`, `Qty ${money(item.totalQty)}`];
    if (item.auditQty) parts.push(`Audit ${money(item.auditQty)}`);
    if (item.inwardQty) parts.push(`Inward ${money(item.inwardQty)}`);
    if (item.outwardQty) parts.push(`Outward ${money(item.outwardQty)}`);
    if (item.fittedQty) parts.push(`Fitted ${money(item.fittedQty)}`);
    if (item.damageQty) parts.push(`Damage ${money(item.damageQty)}`);
    return parts.join(' / ');
  }).join('; ');
  const deviceAuditTrail = Array.from(new Set(scans.map((scan) => firstPresent(scan.deviceName, scan.deviceId)).filter(Boolean))).join(', ');
  const binLocations = Array.from(new Set([
    physicalBins.bin1,
    physicalBins.bin2,
    physicalBins.bin3,
    physicalBins.otherBins,
    ...splitBins(firstPresent(system.binLocation, system.bin) || ''),
    system.systemBinLoc1,
    system.systemBinLoc2,
    system.systemBinLoc3,
    system.binLoc1,
    system.binLoc2,
    system.binLoc3
  ].flatMap((value) => cleanText(value).split(',').map((item) => cleanText(item))).filter(Boolean))).join(', ');

  const transactions = require('../utils/transactionTracking').transactionTrail(scans, group.modifications || []);
  const distinctTracking = key => Array.from(new Set(transactions.map(item => item[key]).filter(Boolean))).join(', ');
  const partInventoryVarianceQty = physicalQty - systemQty;
  return {
    partNum: partNo,
    transactions,
    outwardDeductionQty: Math.abs(breakdown.outwardQty),
    damageDeductionQty: Math.abs(breakdown.damageQty),
    partInventoryVarianceQty,
    systemStockDisplay: hasSystemStock ? systemQty : 'n.a.',
    varianceDisplay: hasSystemStock ? partInventoryVarianceQty : 'n.a.',
    compactScanSources: distinctTracking('scanSourceStamp').replace(/ Scan/g, ''),
    compactUsers: new Set(transactions.map(item => item.transactionUserName).filter(Boolean)).size === 1
      ? transactions.find(item => item.transactionUserName)?.transactionUserName
      : `${new Set(transactions.map(item => item.transactionUserName).filter(Boolean)).size} users`,
    transactionHistory: 'View History',
    reconciliationStatus: !hasSystemStock ? 'System Stock Not Uploaded' : partInventoryVarianceQty === 0 ? 'Matched' : partInventoryVarianceQty < 0 ? 'Shortage' : 'Excess',
    scanSources: distinctTracking('scanSourceStamp'),
    transactionUserIds: distinctTracking('transactionUserId'),
    transactionUserNames: distinctTracking('transactionUserName'),
    transactionDates: distinctTracking('transactionDate'),
    transactionTimes: distinctTracking('transactionTime'),
    transactionTrackingDetails: transactions.map(item => `${item.transactionId} | ${item.movement} ${item.quantity} | Bin ${item.binLocation} | ${item.transactionUserId || 'ID not recorded'} | ${item.transactionUserName || 'Name not recorded'} | ${item.scanSourceStamp} | ${item.transactionDate} ${item.transactionTime}`).join('\n'),
    partNumber: partNo,
    partDescription: hasCatalogue ? unknownIfBlank(pricing.partDescription || catalogue.partDescription || catalogue.partName || '') : (system.partDescription || MASTER_NOT_FOUND_LABEL),
    productCategory: displayCategory(pricing.productCategory || catalogue.productCategory || catalogue.category || ''),
    productGroup: hasCatalogue ? unknownIfBlank(pricing.productGroup || catalogue.productGroup || '') : 'UNKNOWN',
    partSubGroup: hasCatalogue ? unknownIfBlank(pricing.partSubGroup || catalogue.partSubGroup || catalogue.productSubGroup || '') : 'UNKNOWN',
    model: hasCatalogue ? (pricing.model || catalogue.model || '') : '',
    year: hasCatalogue ? (pricing.year || catalogue.manufacturingYear || catalogue.year || '') : '',
    mrp,
    scanUPIMRP: valueSummary.scanUPIMRP,
    currentCatalogueMRP: pricing.mrp,
    averageScannedMRP: valueSummary.averageScannedMRP,
    minScannedMRP: valueSummary.minScannedMRP,
    maxScannedMRP: valueSummary.maxScannedMRP,
    totalScanValue: valueSummary.totalScanValue,
    totalManualValue: valueSummary.totalManualValue,
    finalInventoryValue: pricing.actualStockValue,
    priceChangeCount: valueSummary.priceChangeCount,
    pricePeriod: valueSummary.pricePeriod,
    latestMrpEffectiveDate: masterPriceDateText(catalogue),
    dlc,
    openingStock: systemQty,
    uploadedStockPresent: hasSystemStock,
    physicalQty,
    binPhysicalQty,
    physicalBinQty: binPhysicalQty,
    fittedWorkshopQty: fittedQty,
    totalDealerStockQty,
    auditCountedQty: group.auditCount ? auditCountedQty : null,
    auditCountStatus: group.auditCount ? 'COUNTED' : 'NOT COUNTED',
    auditCountAction: '',
    auditCountBins: auditCount.bins,
    auditId: group.auditId || scans[0]?.auditId || '',
    outwardAfterCountQty: group.auditCount ? movementCounts.outwardAfterCountQty : null,
    fittedAfterCountQty: group.auditCount ? movementCounts.fittedAfterCountQty : null,
    currentPhysicalQty: physicalQty,
    auditCountDlc: group.auditCount ? numberValue(auditCount.dlcSnapshot, 0) : null,
    auditCountedValueDlc: group.auditCount ? money(auditCountedQty * numberValue(auditCount.dlcSnapshot, 0)) : null,
    currentPhysicalStockValueDlc: money(physicalQty * dlc),
    auditCountedAt: auditCount.countedAt || '',
    actualAuditQty: auditedQty,
    finalAuditQty: auditedQty,
    inwardQty: breakdown.inwardQty,
    actualInwardScannedQty: historicalInward.actualInwardScannedQty,
    actualInwardScannedDlcValue: historicalInward.actualInwardScannedDlcValue,
    outwardQty: breakdown.outwardQty,
    fittedQty,
    regdNo: fitted.fittedRegdNo,
    jobCardNo: fitted.fittedJobCardNo,
    fittedRegdNo: fitted.fittedRegdNo,
    fittedJobCardNo: fitted.fittedJobCardNo,
    fittedStatus: breakdown.fittedQty > 0 ? 'Fitted' : 'Not Fitted',
    damageQty: breakdown.damageQty,
    finalAvailableQty,
    shortQty,
    excessQty,
    pricingStatus: pricing.pricingStatus,
    pricingSource: pricing.pricingSource,
    mrpResolution: pricing.mrpResolution,
    dlcResolution: pricing.dlcResolution,
    valuationDate: pricing.valuationDate,
    mrpPriceDate: pricing.mrpPriceDate,
    dlcPriceDate: pricing.dlcPriceDate,
    pricingWarnings: pricing.pricingWarnings,
    warnings: pricing.warnings,
    missingMrp: pricing.missingMrp,
    missingDlc: pricing.missingDlc,
    hasValidMrp: pricing.hasValidMrp,
    hasValidDlc: pricing.hasValidDlc,
    actualStockValue: pricing.actualStockValue,
    dmsStockValue: pricing.dmsStockValue,
    varianceStockValue: pricing.varianceStockValue,
    actualMrpValue: pricing.actualMrpValue,
    dmsMrpValue: pricing.dmsMrpValue,
    varianceMrpValue: pricing.varianceMrpValue,
    physicalValueOnMrp,
    physicalValueOnDlc: pricing.actualStockValue,
    systemQty,
    systemValueOnMrp,
    systemValueOnDlc: pricing.dmsStockValue,
    varianceQty,
    varianceValueOnMrp,
    varianceOnMrp: varianceValueOnMrp,
    varianceOnDlc: pricing.varianceStockValue,
    reservedQty: reservedQtyValue(system) || reservedQtyValue(catalogue),
    action,
    inventoryRiskStatus: status,
    actionRemarks: hasCatalogue ? inventoryRiskAction(status) : MASTER_NOT_FOUND_LABEL,
    scanCount: scans.length,
    scanTypeAction: scanTypes.join(', ') || action,
    scanDetails: scanDetailsForPartwise(scans),
    dealerCode: group.dealerCode || firstScan.dealerCode || '',
    binLoc1: physicalBins.bin1,
    binLoc2: physicalBins.bin2,
    binLoc3: physicalBins.bin3,
    otherBinLocations: physicalBins.otherBins,
    systemBinLoc1: system.systemBinLoc1 || system.binLoc1 || '',
    systemBinLoc2: system.systemBinLoc2 || system.binLoc2 || '',
    systemBinLoc3: system.systemBinLoc3 || system.binLoc3 || '',
    binLocations,
    userAuditTrail,
    userWiseScanSummary,
    deviceAuditTrail,
    lastScanTime: group.lastScanTime || '',
    status,
    masterStatus: hasCatalogue ? 'MASTER FOUND' : 'MASTER NOT FOUND'
  };
}

function sortPartwiseInventoryRows(a, b) {
  const aHasScans = Number(a.scanCount || 0) > 0 || Number(a.physicalQty || 0) !== 0;
  const bHasScans = Number(b.scanCount || 0) > 0 || Number(b.physicalQty || 0) !== 0;
  if (aHasScans !== bHasScans) return aHasScans ? -1 : 1;
  return sortText(a.partNum, b.partNum);
}

function applyPartwiseFilters(rows, query = {}) {
  let filtered = rows;
  if (query.productCategory || query.category) {
    const category = cleanText(query.productCategory || query.category);
    filtered = filtered.filter((row) => new RegExp(escapeRegExp(category), 'i').test(row.productCategory || ''));
  }
  if (query.partNumber) {
    const part = normalizePartNumber(query.partNumber);
    filtered = filtered.filter((row) => normalizePartNumber(row.partNum).includes(part));
  }
  if (query.status) {
    const status = cleanText(query.status).toUpperCase();
    filtered = filtered.filter((row) => cleanText(row.status).toUpperCase() === status);
  }
  if (query.action) {
    const action = displayAction(query.action) || cleanText(query.action);
    filtered = filtered.filter((row) => cleanText(row.action).toUpperCase() === cleanText(action).toUpperCase());
  }
  if (query.productGroup) {
    const productGroup = cleanText(query.productGroup);
    filtered = filtered.filter((row) => new RegExp(escapeRegExp(productGroup), 'i').test(row.productGroup || ''));
  }
  if (query.partSubGroup || query.productSubGroup) {
    const partSubGroup = cleanText(query.partSubGroup || query.productSubGroup);
    filtered = filtered.filter((row) => new RegExp(escapeRegExp(partSubGroup), 'i').test(row.partSubGroup || ''));
  }
  if (query.model) {
    filtered = filtered.filter((row) => new RegExp(escapeRegExp(query.model), 'i').test(row.model || ''));
  }
  if (query.year) {
    filtered = filtered.filter((row) => new RegExp(escapeRegExp(query.year), 'i').test(row.year || row.manufacturingYear || ''));
  }
  switch (cleanText(query.varianceType).toLowerCase()) {
    case 'matched':
      filtered = filtered.filter((row) => ['MATCHED', 'INVENTORY MATCHED'].includes(cleanText(row.status).toUpperCase()) || Number(row.varianceQty || 0) === 0);
      break;
    case 'short':
      filtered = filtered.filter((row) => Number(row.shortQty || 0) > 0 || Number(row.varianceQty || 0) < 0);
      break;
    case 'excess':
      filtered = filtered.filter((row) => Number(row.excessQty || 0) > 0 || Number(row.varianceQty || 0) > 0);
      break;
    case 'extra':
    case 'inventory-addition':
      filtered = filtered.filter((row) => Number(row.systemQty || 0) <= 0 && Number(row.physicalQty || 0) > 0);
      break;
    case 'not-scanned':
    case 'non-moving':
      filtered = filtered.filter((row) => Number(row.systemQty || 0) > 0 && Number(row.physicalQty || 0) === 0);
      break;
    case 'damage':
      filtered = filtered.filter((row) => Number(row.damageQty || 0) > 0);
      break;
    default:
      break;
  }
  if (query.bin || query.binLocation) {
    const bin = cleanText(query.bin || query.binLocation);
    filtered = filtered.filter((row) => [row.binLoc1, row.binLoc2, row.binLoc3, row.otherBinLocations, row.systemBinLoc1, row.systemBinLoc2, row.systemBinLoc3].some((item) => new RegExp(escapeRegExp(bin), 'i').test(item || '')));
  }
  return filtered;
}

function attachReportModifications(groups, changes) {
  const groupsByScanId = new Map();
  groups.forEach((group) => {
    const ids = new Set(group.scans.map(scan => String(scan.uniqueScanId || scan.scanId || scan._id || '')));
    ids.forEach((id) => {
      const matches = groupsByScanId.get(id) || [];
      matches.push(group);
      groupsByScanId.set(id, matches);
    });
    group.modifications = [];
  });
  // `changes` is already ordered by timestamp. Indexing scan IDs once avoids
  // filtering the full change log separately for every report group.
  changes.forEach((change) => {
    const matchingGroups = groupsByScanId.get(String(change.scanId || '')) || [];
    matchingGroups.forEach((group) => group.modifications.push(change));
  });
  groups.forEach((group) => {
    group.modifications.forEach((change) => {
      if (new Date(change.timestamp) > new Date(group.lastScanTime || 0)) group.lastScanTime = change.timestamp;
    });
  });
  return groups;
}

async function buildPartwiseInventoryAuditReport(query = {}) {
  const startTime = performance.now();
  const log = (stage, extra = {}) => {
    const elapsed = (performance.now() - startTime).toFixed(2);
    console.log(`[PERF] Partwise (${elapsed}ms): ${stage}`, extra);
  };
  query = normalizeReportQuery(query);
  const scanFilter = scanBasedFilter({ ...query, category: '', productCategory: '' });
  const includeFullMaster = showFullMasterWithZeroScan(query);
  let [rawScans, dealers, audits, allCatalogueCount] = await Promise.all([
    Inventory.find(scanFilter).select(REPORT_SCAN_SELECT).sort({ timestamp: 1 }).lean(),
    Dealer.find(query.dealerCode ? { dealerCode: query.dealerCode } : {}).sort({ dealerName: 1 }).lean(),
    Audit.find(query.auditId ? { auditId: query.auditId } : (query.dealerCode ? { dealerCode: query.dealerCode } : {})).sort({ createdAt: -1 }).lean(),
    MasterCatalogue.countDocuments({})
  ]);
  const rawScanCountBeforeDedupe = rawScans.length;
  log('Initial data fetched', { rawScans: rawScans.length, dealers: dealers.length, audits: audits.length, catalogueCount: allCatalogueCount });
  rawScans = applyMovementCountRules(uniqueReportScans(rawScans.map(inventoryRoute.publicScan)));

  const groups = new Map();
  const countScopeReady = Boolean(query.dealerCode && query.auditId && !['__NO_AUDIT_SELECTED__', '__NO_ACTIVE_AUDIT__'].includes(query.auditId));
  const auditCountEvents = countScopeReady
    ? await AuditCountEvent.find({ dealerCode: String(query.dealerCode).trim().toUpperCase(), auditId: String(query.auditId).trim() })
      .sort({ timestamp: 1, createdAt: 1 }).lean()
    : [];
  const auditCountsByPart = summarizeAuditCounts(auditCountEvents, {
    dealerCode: query.dealerCode,
    auditId: query.auditId
  });
  const validationLog = {
    totalMasterParts: allCatalogueCount,
    totalScannedParts: 0,
    mergedDuplicateScanRows: rawScanCountBeforeDedupe - rawScans.length,
    matchedParts: 0,
    unmatchedParts: 0,
    totalVarianceQuantity: 0,
    totalVarianceOnMRP: 0,
    totalVarianceOnDLC: 0,
    actualStockValueDLC: 0,
    dmsStockValueDLC: 0,
    actualStockValueMRP: 0,
    dmsStockValueMRP: 0
  };

  rawScans.forEach((scan) => {
    const partNo = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part);
    if (!partNo || /^SYNC/i.test(partNo)) return;
    const dealerCode = cleanText(scan.dealerCode).toUpperCase();
    const scanType = cleanText(scan.scanType || scan.type).toUpperCase();
    const key = [partNo, dealerCode].join('::');
    const group = groups.get(key) || { partNo, dealerCode, scanType, scans: [], physicalQty: 0, binPhysicalQty: 0, lastScanTime: scan.timestamp };
    const qty = physicalScanQty(scan);
    group.scans.push({ ...scan, qty });
    group.physicalQty += qty;
    group.binPhysicalQty += binPhysicalScanQty(scan);
    if (new Date(scan.timestamp) > new Date(group.lastScanTime || 0)) group.lastScanTime = scan.timestamp;
    groups.set(key, group);
  });
  // Partwise is a scan-ledger report: it must contain exactly the distinct
  // scanned parts. Audit count metadata may enrich a scanned row, but must
  // never create a new row by itself.
  auditCountsByPart.forEach((auditCount, partNo) => {
    const key = [partNo, String(query.dealerCode).trim().toUpperCase()].join('::');
    const group = groups.get(key);
    if (group) group.auditCount = auditCount;
  });
  validationLog.totalScannedParts = groups.size;

  // Reuse the append-only modification history so manual additions by other
  // users remain visible even when the current stock row is consolidated.
  const scanIds = rawScans.map(scan => String(scan.uniqueScanId || scan.scanId || scan._id || '')).filter(Boolean);
  const changes = scanIds.length ? await ScanAuditLog.find({
    ...(query.dealerCode ? { dealerCode: query.dealerCode } : {}), scanId: { $in: scanIds },
    action: { $in: ['UPDATE', 'EDIT', 'QUANTITY_UPDATE'] }
  }).sort({ timestamp: 1 }).lean() : [];
  attachReportModifications(Array.from(groups.values()), changes);

  const scannedParts = Array.from(new Set(Array.from(groups.values()).map((group) => group.partNo).filter(Boolean)));
  const systemFilter = {};
  if (query.dealerCode) systemFilter.$or = [
    { dealerCode: String(query.dealerCode).trim().toUpperCase() },
    { dealerCode: '' },
    { dealerCode: { $exists: false } }
  ];
  if (!includeFullMaster) {
    systemFilter.$and = (systemFilter.$and || []).concat([{
      $or: [
        { normalizedPartNumber: { $in: scannedParts } },
        { partNo: { $in: scannedParts } },
        { partNumber: { $in: scannedParts } }
      ]
    }]);
  }
  if (query.partNumber) {
    const part = normalizePartNumber(query.partNumber);
    systemFilter.$and = (systemFilter.$and || []).concat([{
      $or: [{ normalizedPartNumber: { $regex: escapeRegExp(part), $options: 'i' } }, { partNo: { $regex: escapeRegExp(part), $options: 'i' } }, { partNumber: { $regex: escapeRegExp(part), $options: 'i' } }]
    }]);
  }
  if (query.bin || query.binLocation) {
    const bin = cleanText(query.bin || query.binLocation);
    systemFilter.$and = (systemFilter.$and || []).concat([{ $or: [{ bin: { $regex: escapeRegExp(bin), $options: 'i' } }, { binLocation: { $regex: escapeRegExp(bin), $options: 'i' } }] }]);
  }
  const stockFilter = query.dealerCode && query.auditId
    ? { dealerCode: String(query.dealerCode).trim().toUpperCase(), auditId: String(query.auditId).trim() }
    : null;
  if (stockFilter && query.partNumber) {
    const part = normalizePartNumber(query.partNumber);
    stockFilter.$and = (stockFilter.$and || []).concat([{
      $or: [
        { normalizedPartNumber: { $regex: escapeRegExp(part), $options: 'i' } },
        { partNumber: { $regex: escapeRegExp(part), $options: 'i' } }
      ]
    }]);
  }
  if (stockFilter && (query.bin || query.binLocation)) {
    const bin = cleanText(query.bin || query.binLocation);
    stockFilter.$and = (stockFilter.$and || []).concat([{
      $or: [
        { binLoc1: { $regex: escapeRegExp(bin), $options: 'i' } },
        { binLoc2: { $regex: escapeRegExp(bin), $options: 'i' } },
        { binLoc3: { $regex: escapeRegExp(bin), $options: 'i' } },
        { systemBinLoc1: { $regex: escapeRegExp(bin), $options: 'i' } },
        { systemBinLoc2: { $regex: escapeRegExp(bin), $options: 'i' } },
        { systemBinLoc3: { $regex: escapeRegExp(bin), $options: 'i' } }
      ]
    }]);
  }
  const [systemParts, dealerStockRows] = await Promise.all([
    // This can be slow if systemFilter is broad.
    stockFilter ? [] : MasterPart.find(systemFilter).lean(),
    stockFilter ? DealerStock.find(stockFilter).lean() : []
  ]);
  validationLog.totalMasterParts = Math.max(validationLog.totalMasterParts, dealerStockRows.length || systemParts.length);
  const scannedPartSet = new Set(scannedParts);
  const partSet = new Set(scannedParts);
  if (includeFullMaster) {
    systemParts.forEach((part) => {
      const partNo = masterPartNumber(part);
      if (partNo) partSet.add(partNo);
    });
    dealerStockRows.forEach((part) => {
      const partNo = masterPartNumber(part);
      if (partNo) partSet.add(partNo);
    });
  }

  const allParts = Array.from(partSet).filter(Boolean);
  const priceByPart = allParts.length
    ? await getPricesFromPartMaster(allParts, query.dealerCode)
    : new Map();
  log('Prices resolved', { parts: allParts.length, prices: priceByPart.size });
  groups.forEach((group) => {
    const price = priceByPart.get(group.partNo) || null;
    group.scans = group.scans.map((scan) => scanWithSavedAuditPrice(scan, price));
  });
  const systemByPart = new Map();
  systemParts.forEach((part) => {
    const partNo = masterPartNumber(part);
    if (partNo && !systemByPart.has(partNo)) systemByPart.set(partNo, part);
  });
  dealerStockRows.forEach((part) => {
    const partNo = masterPartNumber(part);
    if (!partNo) return;
    systemByPart.set(partNo, {
      ...(systemByPart.get(partNo) || {}),
      ...part,
      dmsStock: Number(part.dmsStock || part.systemQty || 0),
      systemQty: Number(part.systemQty || part.dmsStock || 0)
    });
  });

  const groupedRows = Array.from(groups.values()).map((group) => partwiseRowFrom(group.partNo, group, priceByPart.get(group.partNo), systemByPart.get(group.partNo)));
  const zeroScanRows = includeFullMaster
    ? allParts.filter(partNo => !scannedPartSet.has(partNo))
      .map(partNo => partwiseRowFrom(partNo, { partNo, dealerCode: query.dealerCode, scans: [], physicalQty: 0 }, priceByPart.get(partNo), systemByPart.get(partNo)))
    : [];
  log('Rows grouped', { withScans: groupedRows.length, zeroScans: zeroScanRows.length });
  const rows = applyPartwiseFilters(groupedRows.concat(zeroScanRows), query)
    .sort(sortPartwiseInventoryRows);

  rows.forEach((row) => {
    if (row.status === 'MASTER NOT FOUND') validationLog.unmatchedParts += 1;
    else validationLog.matchedParts += 1;
    validationLog.totalVarianceQuantity += Number(row.varianceQty || 0);
    validationLog.totalVarianceOnMRP += Number(row.varianceOnMrp || 0);
    validationLog.totalVarianceOnDLC += Number(row.varianceOnDlc || 0);
  });
  validationLog.totalVarianceQuantity = money(validationLog.totalVarianceQuantity);
  validationLog.totalVarianceOnMRP = money(validationLog.totalVarianceOnMRP);
  validationLog.totalVarianceOnDLC = money(validationLog.totalVarianceOnDLC);
  const pricingIssues = rows.filter((row) => row.missingMrp || row.missingDlc);
  const valuationSummary = summarizeAuditValuation(rows, { stockUploadPresent: dealerStockRows.length > 0 });
  const pricingCoverage = {
    totalRows: rows.length,
    partsWithValidMrp: rows.filter((row) => Number(row.mrp || 0) > 0).length,
    partsWithValidDlc: rows.filter((row) => Number(row.dlc || 0) > 0).length,
    partsMissingMrp: rows.filter((row) => row.missingMrp).length,
    partsMissingDlc: rows.filter((row) => row.missingDlc).length,
    totalDmsQuantity: money(rows.reduce((sum, row) => sum + Number(row.systemQty || 0), 0)),
    totalActualQuantity: money(rows.reduce((sum, row) => sum + Number(row.totalDealerStockQty || 0), 0)),
    totalPhysicalBinQuantity: money(rows.reduce((sum, row) => sum + Number(row.physicalBinQty || row.physicalQty || 0), 0)),
    totalFittedWorkshopQuantity: money(rows.reduce((sum, row) => sum + Number(row.fittedWorkshopQty || row.fittedQty || 0), 0)),
    totalDealerStockQuantity: money(rows.reduce((sum, row) => sum + Number(row.totalDealerStockQty || 0), 0)),
    auditCountedQuantity: money(rows.reduce((sum, row) => sum + Number(row.auditCountedQty || 0), 0)),
    verifiedAuditCountParts: rows.filter((row) => row.auditCountStatus === 'COUNTED').length,
    auditValuationDlc: money(rows.reduce((sum, row) => sum + Number(row.auditCountedValueDlc || 0), 0)),
    currentPhysicalStockValueDlc: money(rows.reduce((sum, row) => sum + Number(row.currentPhysicalStockValueDlc || 0), 0)),
    auditValuationPricePolicy: PRICE_POLICY,
    totalDmsValue: stockValuationTotals(rows).dmsDlcTotal,
    totalActualValue: stockValuationTotals(rows).actualDlcTotal
  };
  Object.assign(validationLog, {
    actualStockValueDLC: pricingCoverage.totalActualValue,
    dmsStockValueDLC: pricingCoverage.totalDmsValue,
    actualStockValueMRP: stockValuationTotals(rows).actualMrpTotal,
    dmsStockValueMRP: stockValuationTotals(rows).dmsMrpTotal,
    valuationBasis: 'DLC',
    pricingCoverage
  });

  const selectedDealer = query.dealerCode ? dealers.find((dealer) => dealer.dealerCode === String(query.dealerCode).trim().toUpperCase()) : null;
  const selectedAudit = query.auditId ? audits.find((audit) => audit.auditId === String(query.auditId).trim()) : null;
  const summary = {
    generatedAt: formatIstDateTime(new Date()),
    dealerName: query.dealerName || (selectedDealer ? selectedDealer.dealerName : 'All'),
    dealerCode: query.dealerCode || 'All',
    auditId: query.auditId || 'All',
    fromDate: query.from || '',
    toDate: query.to || '',
    productCategory: query.productCategory || query.category || 'All',
    partNumber: query.partNumber || 'All',
    status: query.status || 'All',
    action: query.action || 'All',
    binLocation: query.bin || 'All',
    pricingCoverage,
    auditCountedQuantity: pricingCoverage.auditCountedQuantity,
    auditValuationDlc: pricingCoverage.auditValuationDlc,
    currentPhysicalStockValueDlc: pricingCoverage.currentPhysicalStockValueDlc,
    auditValuationPricePolicy: PRICE_POLICY
  };

  log('Report build complete', { finalRows: rows.length });
  summary.valuationSummary = valuationSummary;
  summary.valuationComplete = valuationSummary.valuationComplete;
  return { rows, columns: partwiseInventoryAuditColumns(), summary, validationLog, selectedDealer, selectedAudit, pricingIssues, pricingCoverage, valuationSummary, priceExceptions: valuationSummary.priceExceptions };
}

async function addPartwiseInventoryAuditSheet(workbook, data, name = 'Part Inventory Audit Report', selectedColumns = null) {
  const columns = Array.isArray(selectedColumns) && selectedColumns.length ? selectedColumns : partwiseInventoryAuditColumns();
  const sheet = workbook.addWorksheet(name.slice(0, 31));
  sheet.columns = columns.map((column) => ({ key: column.key, width: column.width || 18 }));
  // Do not merge a range across the frozen first-column boundary. Excel can
  // redraw/jump while scrolling when a merged title spans frozen and scrollable panes.
  if (columns.length > 1) sheet.mergeCells(1, 2, 1, columns.length);
  const titleCell = sheet.getCell(1, columns.length > 1 ? 2 : 1);
  titleCell.value = 'PART INVENTORY AUDIT REPORT';
  titleCell.font = { bold: true, size: 14 };
  sheet.addRow(['Dealer', data.summary.dealerName || 'All', 'Dealer Code', data.summary.dealerCode || 'All', 'Audit', data.summary.auditId || 'All']);
  sheet.addRow(['Date Range', `${data.summary.fromDate || 'All'} to ${data.summary.toDate || 'All'}`, 'Product Category', data.summary.productCategory || 'All', 'Status', data.summary.status || 'All']);
  sheet.addRow([]);
  sheet.addRow(columns.map((column) => column.header));
  const headerRowNumber = sheet.rowCount;
  data.rows.forEach((row) => sheet.addRow(row));
  const historicalInwardTotals = partwiseHistoricalInwardTotals(data.rows);
  const totalRow = sheet.addRow(columns.map((column, index) => {
    if (index === 0) return 'TOTAL INWARD SCANNED';
    if (column.key === 'actualInwardScannedQty') return historicalInwardTotals.actualInwardScannedQty;
    if (column.key === 'actualInwardScannedDlcValue') return historicalInwardTotals.actualInwardScannedDlcValue;
    return '';
  }));
  columns.forEach((column, index) => {
    if (column.numFmt) sheet.getColumn(index + 1).numFmt = column.numFmt;
  });
  const header = sheet.getRow(headerRowNumber);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153A5B' } };
  header.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  sheet.views = [{ state: 'frozen', xSplit: 1, ySplit: headerRowNumber, topLeftCell: 'B6', activeCell: 'A1', showGridLines: true }];
  sheet.autoFilter = {
    from: { row: headerRowNumber, column: 1 },
    to: { row: headerRowNumber, column: columns.length }
  };
  sheet.eachRow((row) => {
    row.eachCell((cell) => {
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
      cell.alignment = { vertical: 'middle', wrapText: true };
    });
  });
  highlightTotalDealerStockQty(sheet, columns, headerRowNumber);
  ['actualInwardScannedQty', 'actualInwardScannedDlcValue'].forEach((key) => {
    const index = columns.findIndex((column) => column.key === key) + 1;
    if (!index) return;
    sheet.getColumn(index).eachCell({ includeEmpty: false }, (cell, rowNumber) => {
      if (rowNumber < headerRowNumber) return;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2F0D9' } };
      cell.font = { ...(cell.font || {}), bold: true, color: { argb: 'FF375623' } };
      cell.protection = { locked: true };
    });
  });
  totalRow.eachCell({ includeEmpty: true }, (cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC6E0B4' } };
    cell.font = { ...(cell.font || {}), bold: true, color: { argb: 'FF375623' } };
    cell.protection = { locked: true };
    cell.border = {
      top: { style: 'medium', color: { argb: 'FF70AD47' } },
      left: { style: 'thin', color: { argb: 'FF70AD47' } },
      bottom: { style: 'medium', color: { argb: 'FF70AD47' } },
      right: { style: 'thin', color: { argb: 'FF70AD47' } }
    };
  });
  await sheet.protect('daksh-audit-ledger', { spinCount: 1000, selectLockedCells: true, selectUnlockedCells: true, formatCells: false, formatColumns: false, formatRows: false, insertColumns: false, insertRows: false, deleteColumns: false, deleteRows: false, sort: true, autoFilter: true });
  if (!workbook.getWorksheet('Transaction Tracking')) {
    const trail = workbook.addWorksheet('Transaction Tracking');
    trail.columns = [
      ['Part Number', 'partNumber'], ['Transaction ID', 'transactionId'], ['Movement', 'movement'],
      ['Quantity / Adjustment', 'quantity'], ['Bin Location', 'binLocation'], ['User ID', 'transactionUserId'],
      ['User Name', 'transactionUserName'], ['Scan Source', 'scanSourceStamp'],
      ['Transaction Date (IST)', 'transactionDate'], ['Transaction Time (IST)', 'transactionTime'], ['Reason', 'reason']
    ].map(([header, key]) => ({ header, key, width: 24 }));
    data.rows.forEach(row => (row.transactions || []).forEach(transaction => trail.addRow({ partNumber: row.partNumber, ...transaction })));
    trail.views = [{ state: 'frozen', ySplit: 1 }];
    trail.autoFilter = { from: 'A1', to: 'K1' };
    trail.getRow(1).font = { bold: true };
  }
  const trackingSheet = workbook.getWorksheet('Transaction Tracking');
  const firstHistoryRow = new Map();
  trackingSheet.eachRow((row, index) => {
    if (index > 1 && !firstHistoryRow.has(String(row.getCell(1).value))) firstHistoryRow.set(String(row.getCell(1).value), index);
  });
  const historyColumn = columns.findIndex(column => column.key === 'transactionHistory') + 1;
  const dateColumn = columns.findIndex(column => column.key === 'lastScanTime') + 1;
  data.rows.forEach((row, index) => {
    const excelRow = sheet.getRow(headerRowNumber + index + 1);
    if (historyColumn && firstHistoryRow.has(row.partNumber)) excelRow.getCell(historyColumn).value = {
      text: 'View History', hyperlink: `#'Transaction Tracking'!A${firstHistoryRow.get(row.partNumber)}`
    };
    if (dateColumn && row.lastScanTime) {
      excelRow.getCell(dateColumn).value = new Date(new Date(row.lastScanTime).getTime() + 19800000);
      excelRow.getCell(dateColumn).numFmt = 'dd-mmm-yy hh:mm';
    }
  });
  return sheet;
}

function buildPartwiseInventoryAuditPdfBuffer(data) {
  const columns = partwiseInventoryAuditColumns();
  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a3' });
  doc.setFontSize(14);
  doc.text('PART INVENTORY AUDIT REPORT', 24, 28);
  doc.setFontSize(8);
  doc.text(`Dealer: ${data.summary.dealerName || 'All'} | Code: ${data.summary.dealerCode || 'All'} | Audit: ${data.summary.auditId || 'All'} | Date: ${data.summary.fromDate || 'All'} to ${data.summary.toDate || 'All'}`, 24, 44);
  autoTable(doc, {
    startY: 58,
    head: [columns.map((column) => column.header)],
    body: data.rows.map((row) => columns.map((column) => {
      const value = column.key === 'lastScanTime' ? formatIstDateTime(row.lastScanTime)
        : column.key === 'transactionHistory' ? 'See history pages' : row[column.key];
      return typeof value === 'number' ? value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : String(value ?? '');
    })),
    styles: { fontSize: 5, cellPadding: 1.5, overflow: 'linebreak' },
    headStyles: { fillColor: [21, 58, 91], textColor: [255, 255, 255] },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    margin: { left: 12, right: 12 }
  });
  if (data.rows.some(row => row.transactions?.length)) {
  doc.addPage();
  doc.setFontSize(14);
  doc.text('TRANSACTION HISTORY', 24, 28);
  autoTable(doc, {
    startY: 44,
    head: [['Part Number', 'Date & Time (IST)', 'Movement', 'Qty / Adjustment', 'Bin', 'User', 'Source', 'User ID', 'Transaction ID']],
    body: data.rows.flatMap(row => (row.transactions || []).map(item => [row.partNumber,
      `${item.transactionDate} ${item.transactionTime}`, item.movement, item.quantity, item.binLocation,
      item.transactionUserName || 'Not recorded', item.scanSourceStamp, item.transactionUserId || 'Not recorded', item.transactionId])),
    styles: { fontSize: 7, cellPadding: 3, overflow: 'linebreak' },
    headStyles: { fillColor: [21, 58, 91] }, margin: { left: 24, right: 24 }
  });
  }
  return Buffer.from(doc.output('arraybuffer'));
}


function categoryVarianceColumns() {
  return [
    { header: 'Product Category', key: 'productCategory', width: 28 },
    { header: 'Action / Scan Type', key: 'action', width: 22 },
    { header: 'Total Scanned Parts', key: 'totalScannedParts', width: 22, numFmt: '#,##0' },
    { header: 'Total Scanned Quantity', key: 'totalScannedQuantity', width: 24, numFmt: '#,##0.00' },
    { header: 'Actual Stock Value (DLC)', key: 'sumPhysicalValueOnDLC', width: 26, numFmt: '#,##0.00' },
    { header: 'DMS Stock Value (DLC)', key: 'sumDmsValueOnDLC', width: 26, numFmt: '#,##0.00' },
    { header: 'Variance Value (DLC)', key: 'sumVarianceOnDLC', width: 24, numFmt: '#,##0.00' },
    { header: 'Actual MRP Value (Reference)', key: 'sumPhysicalValueOnMRP', width: 28, numFmt: '#,##0.00' },
    { header: 'DMS MRP Value (Reference)', key: 'sumDmsValueOnMRP', width: 28, numFmt: '#,##0.00' },
    { header: 'Variance MRP Value (Reference)', key: 'sumVarianceOnMRP', width: 30, numFmt: '#,##0.00' }
  ];
}

async function masterMapsForScans(scans = []) {
  const partNumbers = Array.from(new Set(scans.map((scan) => normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part)).filter(Boolean)));
  const masterByDealer = new Map();
  const masterByPart = new Map();
  const masters = partNumbers.length ? await getPricesFromPartMaster(partNumbers) : new Map();
  masters.forEach((master) => {
    const partNo = masterPartNumber(master);
    const dealerCode = cleanText(master.dealerCode).toUpperCase();
    if (partNo && dealerCode) masterByDealer.set(masterKey(partNo, dealerCode), master);
    if (partNo && !masterByPart.has(partNo)) masterByPart.set(partNo, master);
  });
  return { masterByDealer, masterByPart };
}

function addCategoryVarianceGroup(groupMap, productCategory, action, varianceQty, mrp, dlc) {
  const category = displayCategory(productCategory);
  const key = `${category}::${action}`;
  const group = groupMap.get(key) || {
    productCategory: category,
    action,
    sumVarianceOnMRP: 0,
    sumVarianceOnDLC: 0,
    rowType: 'detail'
  };
  group.sumVarianceOnMRP += varianceQty * mrp;
  group.sumVarianceOnDLC += varianceQty * dlc;
  groupMap.set(key, group);
}

async function buildCategoryWiseVarianceSummary(query = {}, providedPartwise = null) {
  query = normalizeReportQuery(query);
  {
  const partwise = providedPartwise || await cachedBuildPartwiseInventoryAuditReport(query);
  const groupMap = new Map();
  partwise.rows.forEach((row) => {
    const category = displayCategory(row.productCategory);
    const action = row.scanTypeAction || row.action || partwiseAction(Number(row.varianceQty || 0), Number(row.systemQty || 0) > 0, Number(row.physicalQty || 0));
    const key = `${category}::${action}`;
    const group = groupMap.get(key) || {
      productCategory: category,
      action,
      partSet: new Set(),
      totalScannedParts: 0,
      totalScannedQuantity: 0,
      sumPhysicalValueOnMRP: 0,
      sumPhysicalValueOnDLC: 0,
      sumDmsValueOnMRP: 0,
      sumDmsValueOnDLC: 0,
      sumVarianceOnMRP: 0,
      sumVarianceOnDLC: 0,
      rowType: 'detail'
    };
    if (Number(row.physicalQty || 0) > 0) group.partSet.add(row.partNum || row.partNumber || row.partNo);
    group.totalScannedQuantity += Number(row.physicalQty || 0);
    group.sumPhysicalValueOnMRP += Number(row.physicalValueOnMrp || 0);
    group.sumPhysicalValueOnDLC += Number(row.physicalValueOnDlc || 0);
    group.sumDmsValueOnMRP += Number(row.systemValueOnMrp || 0);
    group.sumDmsValueOnDLC += Number(row.systemValueOnDlc || 0);
    group.sumVarianceOnMRP += Number(row.varianceOnMrp || 0);
    group.sumVarianceOnDLC += Number(row.varianceOnDlc || 0);
    groupMap.set(key, group);
  });

  const detailRows = Array.from(groupMap.values()).map((row) => ({
    ...row,
    partSet: undefined,
    totalScannedParts: row.partSet.size,
    totalScannedQuantity: money(row.totalScannedQuantity),
    sumPhysicalValueOnMRP: money(row.sumPhysicalValueOnMRP),
    sumPhysicalValueOnDLC: money(row.sumPhysicalValueOnDLC),
    sumDmsValueOnMRP: money(row.sumDmsValueOnMRP),
    sumDmsValueOnDLC: money(row.sumDmsValueOnDLC),
    sumVarianceOnMRP: money(row.sumVarianceOnMRP),
    sumVarianceOnDLC: money(row.sumVarianceOnDLC)
  })).sort(sortCategoryVarianceRows);
  const byCategory = new Map();
  detailRows.forEach((row) => {
    const subtotal = byCategory.get(row.productCategory) || { totalScannedParts: 0, totalScannedQuantity: 0, sumPhysicalValueOnMRP: 0, sumPhysicalValueOnDLC: 0, sumDmsValueOnMRP: 0, sumDmsValueOnDLC: 0, sumVarianceOnMRP: 0, sumVarianceOnDLC: 0 };
    subtotal.totalScannedParts += Number(row.totalScannedParts || 0);
    subtotal.totalScannedQuantity += Number(row.totalScannedQuantity || 0);
    subtotal.sumPhysicalValueOnMRP += Number(row.sumPhysicalValueOnMRP || 0);
    subtotal.sumPhysicalValueOnDLC += Number(row.sumPhysicalValueOnDLC || 0);
    subtotal.sumDmsValueOnMRP += Number(row.sumDmsValueOnMRP || 0);
    subtotal.sumDmsValueOnDLC += Number(row.sumDmsValueOnDLC || 0);
    subtotal.sumVarianceOnMRP += Number(row.sumVarianceOnMRP || 0);
    subtotal.sumVarianceOnDLC += Number(row.sumVarianceOnDLC || 0);
    byCategory.set(row.productCategory, subtotal);
  });

  const rows = [];
  Array.from(byCategory.keys()).sort(sortText).forEach((category) => {
    CATEGORY_VARIANCE_ACTIONS.forEach((action) => {
      const row = detailRows.find((item) => item.productCategory === category && item.action === action);
      if (row) rows.push(row);
    });
    detailRows
      .filter((item) => item.productCategory === category && !CATEGORY_VARIANCE_ACTIONS.includes(item.action))
      .forEach((row) => rows.push(row));
    const subtotal = byCategory.get(category);
    rows.push({
      productCategory: `${category} TOTAL`,
      action: '',
      totalScannedParts: subtotal.totalScannedParts,
      totalScannedQuantity: money(subtotal.totalScannedQuantity),
      sumPhysicalValueOnMRP: money(subtotal.sumPhysicalValueOnMRP),
      sumPhysicalValueOnDLC: money(subtotal.sumPhysicalValueOnDLC),
      sumDmsValueOnMRP: money(subtotal.sumDmsValueOnMRP),
      sumDmsValueOnDLC: money(subtotal.sumDmsValueOnDLC),
      sumVarianceOnMRP: money(subtotal.sumVarianceOnMRP),
      sumVarianceOnDLC: money(subtotal.sumVarianceOnDLC),
      rowType: 'subtotal'
    });
  });

  const grandTotal = {
    totalScannedParts: rows.filter((row) => row.rowType === 'subtotal').reduce((sum, row) => sum + Number(row.totalScannedParts || 0), 0),
    totalScannedQuantity: money(rows.filter((row) => row.rowType === 'subtotal').reduce((sum, row) => sum + Number(row.totalScannedQuantity || 0), 0)),
    sumPhysicalValueOnMRP: money(rows.filter((row) => row.rowType === 'subtotal').reduce((sum, row) => sum + Number(row.sumPhysicalValueOnMRP || 0), 0)),
    sumPhysicalValueOnDLC: money(rows.filter((row) => row.rowType === 'subtotal').reduce((sum, row) => sum + Number(row.sumPhysicalValueOnDLC || 0), 0)),
    sumDmsValueOnMRP: money(rows.filter((row) => row.rowType === 'subtotal').reduce((sum, row) => sum + Number(row.sumDmsValueOnMRP || 0), 0)),
    sumDmsValueOnDLC: money(rows.filter((row) => row.rowType === 'subtotal').reduce((sum, row) => sum + Number(row.sumDmsValueOnDLC || 0), 0)),
    sumVarianceOnMRP: money(rows.filter((row) => row.rowType === 'subtotal').reduce((sum, row) => sum + Number(row.sumVarianceOnMRP || 0), 0)),
    sumVarianceOnDLC: money(rows.filter((row) => row.rowType === 'subtotal').reduce((sum, row) => sum + Number(row.sumVarianceOnDLC || 0), 0))
  };
  const validationLog = {
    ...partwise.validationLog,
    grandTotalMRP: grandTotal.sumVarianceOnMRP,
    grandTotalDLC: grandTotal.sumVarianceOnDLC
  };
  const valuationSummary = summarizeAuditValuation(partwise.rows, { stockUploadPresent: partwise.valuationSummary?.reconciliationComplete });
  const applyCategoryValues = (target, input) => {
    const valuation = summarizeAuditValuation(input);
    Object.assign(target, { sumPhysicalValueOnMRP: valuation.totalPhysicalMrpValue,
      sumPhysicalValueOnDLC: valuation.totalPhysicalDlcValue,
      sumDmsValueOnMRP: valuation.totalDmsMrpValue, sumDmsValueOnDLC: valuation.totalDmsDlcValue,
      sumVarianceOnMRP: valuation.totalVarianceMrpValue, sumVarianceOnDLC: valuation.totalVarianceDlcValue,
      valuationComplete: valuation.valuationComplete });
  };
  rows.forEach(row => applyCategoryValues(row, partwise.rows.filter(part => displayCategory(part.productCategory) === row.productCategory
    && (row.rowType === 'subtotal' || (part.scanTypeAction || part.action || partwiseAction(Number(part.varianceQty || 0), Number(part.systemQty || 0) > 0, Number(part.physicalQty || 0))) === row.action))));
  applyCategoryValues(grandTotal, partwise.rows);
  return { rows, grandTotal, validationLog, summary: partwise.summary, selectedDealer: partwise.selectedDealer, selectedAudit: partwise.selectedAudit, valuationSummary, priceExceptions: valuationSummary.priceExceptions };
  }

  const productCategoryFilter = displayCategory(query.productCategory || query.category || '');
  const hasProductCategoryFilter = Boolean(cleanText(query.productCategory || query.category));
  const actionFilter = displayAction(query.action);
  const filter = scanBasedFilter({ ...query, category: '' });
  let [rawScans, dealers, audits] = await Promise.all([
    Inventory.find(filter).select(REPORT_SCAN_SELECT).sort({ timestamp: 1 }).lean(),
    Dealer.find({}).sort({ dealerName: 1 }).lean(),
    Audit.find({}).sort({ createdAt: -1 }).lean()
  ]);
  rawScans = applyMovementCountRules(uniqueReportScans(rawScans.map(inventoryRoute.publicScan)));
  const { masterByDealer, masterByPart } = await masterMapsForScans(rawScans);
  const groupMap = new Map();
  const validationLog = {
    totalRowsProcessed: 0,
    unmatchedMasterRows: 0,
    grandTotalMRP: 0,
    grandTotalDLC: 0
  };

  rawScans.forEach((scan) => {
    validationLog.totalRowsProcessed += 1;

    const partNo = normalizePartNumber(scan.normalizedPartNumber || scan.partNumber || scan.part);
    const dealerCode = cleanText(scan.dealerCode).toUpperCase();
    const master = masterByDealer.get(masterKey(partNo, dealerCode)) || masterByPart.get(partNo) || null;
    if (!master) validationLog.unmatchedMasterRows += 1;
    const category = master ? displayCategory(resolveCategoryFromMaster(master)) : 'Uncategorized';
    const action = actionForScan(scan) || 'Inward';
    if (hasProductCategoryFilter && category !== productCategoryFilter) return;

    const qty = numberValue(scan.qty !== undefined ? scan.qty : scan.quantity, 0);
    const priceSnapshot = auditPartPrice([scan], null, master);
    const mrp = numberValue(priceSnapshot && priceSnapshot.mrp, 0);
    const dlc = numberValue(priceSnapshot && priceSnapshot.dlc, 0);
    if (actionFilter === 'Inventory Matched') {
      addCategoryVarianceGroup(groupMap, category, 'Inventory Matched', 0, mrp, dlc);
      return;
    }
    if (actionFilter && action !== actionFilter) return;

    const varianceQty = signedVarianceQty(action, qty);
    addCategoryVarianceGroup(groupMap, category, action, varianceQty, mrp, dlc);
    if (action !== 'Inventory Matched' && (!actionFilter || actionFilter === 'Inventory Matched')) {
      addCategoryVarianceGroup(groupMap, category, 'Inventory Matched', 0, mrp, dlc);
    }
  });

  const detailRows = Array.from(groupMap.values()).map((row) => ({
    ...row,
    sumVarianceOnMRP: money(row.sumVarianceOnMRP),
    sumVarianceOnDLC: money(row.sumVarianceOnDLC)
  })).sort(sortCategoryVarianceRows);

  const byCategory = new Map();
  detailRows.forEach((row) => {
    const subtotal = byCategory.get(row.productCategory) || { sumVarianceOnMRP: 0, sumVarianceOnDLC: 0 };
    subtotal.sumVarianceOnMRP += Number(row.sumVarianceOnMRP || 0);
    subtotal.sumVarianceOnDLC += Number(row.sumVarianceOnDLC || 0);
    byCategory.set(row.productCategory, subtotal);
  });

  const rows = [];
  Array.from(byCategory.keys()).sort(sortText).forEach((category) => {
    CATEGORY_VARIANCE_ACTIONS.forEach((action) => {
      const row = detailRows.find((item) => item.productCategory === category && item.action === action);
      if (row) rows.push(row);
    });
    const subtotal = byCategory.get(category);
    rows.push({
      productCategory: `${category} TOTAL`,
      action: '',
      sumVarianceOnMRP: money(subtotal.sumVarianceOnMRP),
      sumVarianceOnDLC: money(subtotal.sumVarianceOnDLC),
      rowType: 'subtotal'
    });
  });

  const grandTotal = {
    sumVarianceOnMRP: money(rows.filter((row) => row.rowType === 'subtotal').reduce((sum, row) => sum + Number(row.sumVarianceOnMRP || 0), 0)),
    sumVarianceOnDLC: money(rows.filter((row) => row.rowType === 'subtotal').reduce((sum, row) => sum + Number(row.sumVarianceOnDLC || 0), 0))
  };
  validationLog.grandTotalMRP = grandTotal.sumVarianceOnMRP;
  validationLog.grandTotalDLC = grandTotal.sumVarianceOnDLC;

  const selectedDealer = query.dealerCode ? dealers.find((dealer) => dealer.dealerCode === String(query.dealerCode).trim().toUpperCase()) : null;
  const selectedAudit = query.auditId ? audits.find((audit) => audit.auditId === String(query.auditId).trim()) : null;
  const summary = {
    generatedAt: formatIstDateTime(new Date()),
    dealerName: query.dealerName || (selectedDealer ? selectedDealer.dealerName : 'All'),
    dealerCode: query.dealerCode || 'All',
    auditId: query.auditId || 'All',
    fromDate: query.from || '',
    toDate: query.to || '',
    productCategory: hasProductCategoryFilter ? productCategoryFilter : 'All',
    action: actionFilter || 'All'
  };

  return { rows, grandTotal, validationLog, summary, selectedDealer, selectedAudit };
}

function addCategoryWiseVarianceSheet(workbook, data, name = 'Category Wise Variance Summary') {
  const sheet = workbook.addWorksheet(name.slice(0, 31));
  const columns = categoryVarianceColumns();
  sheet.columns = columns.map((column) => ({ key: column.key, width: column.width || 18 }));
  sheet.mergeCells(1, 1, 1, columns.length);
  sheet.getCell('A1').value = 'CATEGORY WISE VARIANCE SUMMARY';
  sheet.getCell('A1').font = { bold: true, size: 14 };
  sheet.addRow(['Dealer', data.summary.dealerName || 'All', 'Dealer Code', data.summary.dealerCode || 'All']);
  sheet.addRow(['Audit ID', data.summary.auditId || 'All', 'Date Range', `${data.summary.fromDate || 'All'} to ${data.summary.toDate || 'All'}`]);
  sheet.addRow([]);
  sheet.addRow(columns.map((column) => column.header));
  const headerRowNumber = sheet.rowCount;
  data.rows.forEach((row) => sheet.addRow({
    productCategory: row.productCategory,
    action: row.action,
    totalScannedParts: Number(row.totalScannedParts || 0),
    totalScannedQuantity: Number(row.totalScannedQuantity || 0),
    sumPhysicalValueOnMRP: Number(row.sumPhysicalValueOnMRP || 0),
    sumPhysicalValueOnDLC: Number(row.sumPhysicalValueOnDLC || 0),
    sumDmsValueOnMRP: Number(row.sumDmsValueOnMRP || 0),
    sumDmsValueOnDLC: Number(row.sumDmsValueOnDLC || 0),
    sumVarianceOnMRP: Number(row.sumVarianceOnMRP || 0),
    sumVarianceOnDLC: Number(row.sumVarianceOnDLC || 0)
  }));
  sheet.addRow({
    productCategory: 'Grand Total',
    action: '',
    totalScannedParts: Number(data.grandTotal.totalScannedParts || 0),
    totalScannedQuantity: Number(data.grandTotal.totalScannedQuantity || 0),
    sumPhysicalValueOnMRP: Number(data.grandTotal.sumPhysicalValueOnMRP || 0),
    sumPhysicalValueOnDLC: Number(data.grandTotal.sumPhysicalValueOnDLC || 0),
    sumDmsValueOnMRP: Number(data.grandTotal.sumDmsValueOnMRP || 0),
    sumDmsValueOnDLC: Number(data.grandTotal.sumDmsValueOnDLC || 0),
    sumVarianceOnMRP: Number(data.grandTotal.sumVarianceOnMRP || 0),
    sumVarianceOnDLC: Number(data.grandTotal.sumVarianceOnDLC || 0)
  });

  const header = sheet.getRow(headerRowNumber);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153A5B' } };
  columns.forEach((column, index) => {
    if (column.numFmt) sheet.getColumn(index + 1).numFmt = column.numFmt;
  });
  sheet.eachRow((row, rowNumber) => {
    row.eachCell((cell) => {
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
    });
    const label = String(row.getCell(1).value || '');
    if (rowNumber > headerRowNumber && (/TOTAL$/i.test(label) || label === 'Grand Total')) {
      row.font = { bold: true };
    }
    if (label === 'Grand Total') {
      row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F2FC' } };
    }
  });
  sheet.views = [{ state: 'frozen', ySplit: headerRowNumber }];
  return sheet;
}

function buildCategoryWiseVariancePdfBuffer(data) {
  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
  const columns = categoryVarianceColumns();
  doc.setFontSize(14);
  doc.text('CATEGORY WISE VARIANCE SUMMARY', 24, 26);
  doc.setFontSize(9);
  doc.text(`Dealer: ${data.summary.dealerName || 'All'} | Code: ${data.summary.dealerCode || 'All'} | Audit: ${data.summary.auditId || 'All'} | Date: ${data.summary.fromDate || 'All'} to ${data.summary.toDate || 'All'}`, 24, 42);
  const body = data.rows.concat([{ productCategory: 'Grand Total', action: '', ...data.grandTotal, rowType: 'grandTotal' }]).map((row) => columns.map((column) => {
    const value = row[column.key];
    return typeof value === 'number' || column.numFmt ? Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: column.key === 'totalScannedParts' ? 0 : 2, maximumFractionDigits: column.key === 'totalScannedParts' ? 0 : 2 }) : String(value || '');
  }));
  autoTable(doc, {
    startY: 58,
    head: [columns.map((column) => column.header)],
    body,
    styles: { fontSize: 6, cellPadding: 3 },
    headStyles: { fillColor: [21, 58, 91], textColor: [255, 255, 255] },
    didParseCell: (hookData) => {
      if (hookData.section !== 'body') return;
      const label = String(hookData.row.raw[0] || '');
      if (/TOTAL$/i.test(label) || label === 'Grand Total') hookData.cell.styles.fontStyle = 'bold';
      if (label === 'Grand Total') hookData.cell.styles.fillColor = [232, 242, 252];
    }
  });
  return Buffer.from(doc.output('arraybuffer'));
}

const STOCK_SUMMARY_TITLE = 'Stock Summary Report';
const STOCK_SUMMARY_CATEGORIES = [
  'HHML Parts',
  'VIDA Parts',
  'HHML Publication',
  'HHML Tyre',
  'Lubricant',
  'Accessories',
  'Merchandise',
  'Helmet',
  'Tools',
  'HHML Consumables',
  'Uncategorized'
];

function stockSummaryColumns() {
  return [
    { header: 'Category', key: 'category', width: 20 },
    { header: 'DMS Value (DLC)', key: 'dmsValue', width: 18 },
    { header: 'Part Lines', key: 'dmsPartLines', width: 12 },
    { header: 'Quantity', key: 'dmsQuantity', width: 14 },
    { header: 'Actual Value (DLC)', key: 'physicalValue', width: 18 },
    { header: 'Part Lines', key: 'physicalPartLines', width: 12 },
    { header: 'Quantity', key: 'physicalQuantity', width: 14 },
    { header: 'Excess Value (DLC)', key: 'excessValue', width: 18 },
    { header: 'Part Lines', key: 'excessPartLines', width: 12 },
    { header: 'Short Value (DLC)', key: 'shortValue', width: 18 },
    { header: 'Part Lines', key: 'shortPartLines', width: 12 },
    { header: 'Net Difference (DLC)', key: 'netDifference', width: 20 }
  ];
}

function stockSummaryQty(scan = {}) {
  if (scan._reportSignedQty !== undefined) return signedScanQuantity(scan, 0);
  const qty = numberValue(scan.qty !== undefined ? scan.qty : scan.quantity, 0);
  const type = cleanText(scan.scanType || scan.type).toUpperCase();
  if (type === 'INWARD') return Math.abs(qty);
  if (['OUTWARD', 'FITTED', 'DAMAGE'].includes(type)) return -Math.abs(qty);
  if (type === 'VERIFICATION') return 0;
  return 0;
}

function stockSummaryCategoryText(row = {}) {
  return [row.productCategory, row.category, row.productGroup, row.partSubGroup, row.partDescription].filter(Boolean).join(' ').toUpperCase();
}

function stockSummaryRowMatchesFilters(row = {}, query = {}) {
  const category = cleanText(query.productCategory || query.category);
  if (category && !new RegExp(escapeRegExp(category), 'i').test(row.productCategory || '')) return false;
  if (query.model && !new RegExp(escapeRegExp(query.model), 'i').test(row.model || '')) return false;
  if (query.year && ![row.year, row.manufacturingYear].some((value) => new RegExp(escapeRegExp(query.year), 'i').test(value || ''))) return false;
  if (query.productGroup && !new RegExp(escapeRegExp(query.productGroup), 'i').test(row.productGroup || '')) return false;
  if ((query.partSubGroup || query.productSubGroup) && !new RegExp(escapeRegExp(query.partSubGroup || query.productSubGroup), 'i').test(row.partSubGroup || '')) return false;
  return true;
}

function emptyStockSummaryCategory(category) {
  return {
    category,
    dmsValue: 0,
    dmsPartLines: 0,
    dmsQuantity: 0,
    physicalValue: 0,
    physicalPartLines: 0,
    physicalQuantity: 0,
    excessValue: 0,
    excessPartLines: 0,
    shortValue: 0,
    shortPartLines: 0,
    netDifference: 0
  };
}

function stockSummaryDlcRate(row = {}) {
  return firstPositiveNumber(row.currentCatalogueDLC, row.dlc);
}

function stockSummarySystemQty(row = {}) {
  return firstPositiveNumber(row.systemQty, row.dmsQty, row.openingStock, row.dmsStock);
}

function stockSummaryPhysicalQty(row = {}) {
  // Reconcile the same dealer-owned quantity used by the partwise valuation,
  // including stock fitted to vehicles as well as stock in bins.
  if (row.totalDealerStockQty !== undefined && row.totalDealerStockQty !== null && row.totalDealerStockQty !== '') {
    return numberValue(row.totalDealerStockQty, 0);
  }
  return firstPositiveNumber(row.finalAuditQty, row.actualAuditQty, row.physicalQty, row.actualQty);
}

function stockSummaryDmsValue(row = {}) {
  const dlc = stockSummaryDlcRate(row);
  const qty = stockSummarySystemQty(row);
  return dlc > 0 ? money(qty * dlc) : 0;
}

function stockSummaryActualValue(row = {}) {
  const dlc = stockSummaryDlcRate(row);
  const qty = stockSummaryPhysicalQty(row);
  return dlc > 0 ? money(qty * dlc) : 0;
}

function stockSummaryVarianceValue(row = {}) {
  const dlc = stockSummaryDlcRate(row);
  if (!(dlc > 0)) return 0;
  return money((stockSummaryPhysicalQty(row) - stockSummarySystemQty(row)) * dlc);
}

function stockSummaryCategory(row = {}) {
  return displayCategory(row.productCategory || '');
}

function addStockSummaryMatrixValues(total, row = {}) {
  const systemQty = stockSummarySystemQty(row);
  const physicalQty = stockSummaryPhysicalQty(row);
  const varianceQty = physicalQty - systemQty;
  const dmsValue = stockSummaryDmsValue(row);
  const physicalValue = stockSummaryActualValue(row);
  const varianceValue = Math.abs(stockSummaryVarianceValue(row));
  total.dmsValue += dmsValue;
  total.dmsQuantity += systemQty;
  if (systemQty !== 0) total.dmsPartLines += 1;
  total.physicalValue += physicalValue;
  total.physicalQuantity += physicalQty;
  if (physicalQty !== 0) total.physicalPartLines += 1;
  if (varianceQty > 0) {
    total.excessValue += varianceValue;
    total.excessPartLines += 1;
  } else if (varianceQty < 0) {
    total.shortValue += varianceValue;
    total.shortPartLines += 1;
  }
  total.netDifference += stockSummaryVarianceValue(row);
}

function roundStockSummaryMatrixRow(row = {}) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (key === 'category' || key === 'rowType') return [key, value];
    return [key, money(value)];
  }));
}

function stockSummaryMatrixRows(rows = []) {
  const knownCategories = STOCK_SUMMARY_CATEGORIES.slice();
  const extraCategories = Array.from(new Set(rows.map((row) => stockSummaryCategory(row)).filter((category) => category && !knownCategories.includes(category))));
  const categoryOrder = knownCategories.concat(extraCategories);
  const buckets = new Map(categoryOrder.map((category) => [category, emptyStockSummaryCategory(category)]));
  rows.forEach((row) => {
    const category = stockSummaryCategory(row);
    const bucket = buckets.get(category) || emptyStockSummaryCategory(category);
    addStockSummaryMatrixValues(bucket, row);
    buckets.set(category, bucket);
  });
  return categoryOrder.map((category) => roundStockSummaryMatrixRow(buckets.get(category) || emptyStockSummaryCategory(category)));
}

function stockSummaryGrandTotal(rows = []) {
  const total = rows.reduce((summary, row) => {
    stockSummaryColumns().forEach((column) => {
      if (column.key !== 'category') summary[column.key] += Number(row[column.key] || 0);
    });
    return summary;
  }, emptyStockSummaryCategory('Grand Total'));
  return { ...roundStockSummaryMatrixRow(total), rowType: 'total' };
}

function stockSummaryDamageValue(rows = []) {
  return money(rows.reduce((sum, row) => {
    const dlc = stockSummaryDlcRate(row);
    if (!(dlc > 0)) return sum;
    return sum + Math.abs(Number(row.damageQty || 0)) * dlc;
  }, 0));
}

function stockSummaryFooterTotals(rows = []) {
  const totals = rows.reduce((summary, row) => {
    const dlc = stockSummaryDlcRate(row);
    const manualQty = Math.abs(numberValue(row.manualQty || 0, 0));
    const damageQty = Math.abs(numberValue(row.damageQty || 0, 0));
    const varianceQty = stockSummaryPhysicalQty(row) - stockSummarySystemQty(row);
    const varianceValue = stockSummaryVarianceValue(row);

    if (dlc > 0) {
      summary.manualContribution += manualQty * dlc;
      summary.damagedItemsValue += damageQty * dlc;
    }
    if (varianceQty > 0) summary.totalExcessValue += Math.abs(varianceValue);
    else if (varianceQty < 0) summary.totalShortValue += Math.abs(varianceValue);
    return summary;
  }, {
    damagedItemsValue: 0,
    manualContribution: 0,
    totalShortValue: 0,
    totalExcessValue: 0
  });

  return {
    damagedItemsValue: money(totals.damagedItemsValue),
    manualContribution: money(totals.manualContribution),
    totalShortValue: money(totals.totalShortValue),
    totalExcessValue: money(totals.totalExcessValue),
    netDiff: money(totals.totalExcessValue - totals.totalShortValue)
  };
}

function stockSummaryUndefinedDeadLineValue(rows = []) {
  return money(rows.reduce((sum, row) => {
    const systemQty = stockSummarySystemQty(row);
    const physicalQty = stockSummaryPhysicalQty(row);
    if (!(systemQty > 0 && physicalQty === 0)) return sum;
    return sum + stockSummaryDmsValue(row);
  }, 0));
}

function stockSummaryReconciliationSummary(rows = [], grandTotal = {}, footer = {}) {
  const dmsStockValue = money(grandTotal.dmsValue || 0);
  const actualPhysicalStockValue = money(grandTotal.physicalValue || 0);
  const varianceValue = money(actualPhysicalStockValue - dmsStockValue);
  const finalNetDifference = money(footer.netDiff ?? varianceValue);
  const undefinedDeadLineItems = money(footer.undefinedItemsDeadlineValue ?? stockSummaryUndefinedDeadLineValue(rows));
  const summary = {
    dmsStockValue,
    actualPhysicalStockValue,
    varianceValue,
    shortagesIdentified: money(footer.totalShortValue || 0),
    excessStockIdentified: money(footer.totalExcessValue || 0),
    damagedItemsConsidered: money(footer.damagedItemsValue || 0),
    manualContributionAdjustment: money(footer.manualContribution || 0),
    undefinedDeadLineItems,
    finalNetDifference,
    status: stockSummaryStatus(finalNetDifference),
    remarks: stockSummaryRemarks(finalNetDifference)
  };
  return {
    ...summary,
    rows: [
      { label: 'DMS Stock Value', value: summary.dmsStockValue, displayValue: stockSummaryAmountText(summary.dmsStockValue), kind: 'currency' },
      { label: 'Actual Physical Stock Value', value: summary.actualPhysicalStockValue, displayValue: stockSummaryAmountText(summary.actualPhysicalStockValue), kind: 'currency' },
      { label: 'Variance Value', value: summary.varianceValue, displayValue: stockSummaryAmountTextSigned(summary.varianceValue), kind: 'variance' },
      { label: 'Shortages Identified', value: summary.shortagesIdentified, displayValue: stockSummaryAmountText(summary.shortagesIdentified), kind: 'short' },
      { label: 'Excess Stock Identified', value: summary.excessStockIdentified, displayValue: stockSummaryAmountText(summary.excessStockIdentified), kind: 'excess' },
      { label: 'Damaged Items Considered', value: summary.damagedItemsConsidered, displayValue: stockSummaryAmountText(summary.damagedItemsConsidered), kind: 'damage' },
      { label: 'Manual Contribution / Adjustment', value: summary.manualContributionAdjustment, displayValue: stockSummaryAmountText(summary.manualContributionAdjustment), kind: 'manual' },
      { label: 'Undefined / Dead Line Items', value: summary.undefinedDeadLineItems, displayValue: stockSummaryAmountText(summary.undefinedDeadLineItems), kind: 'undefined' },
      { label: 'FINAL NET DIFFERENCE', value: summary.finalNetDifference, displayValue: stockSummaryAmountTextSigned(summary.finalNetDifference), kind: 'net' },
      { label: 'Status', value: summary.status, displayValue: summary.status, kind: 'status' },
      { label: 'Remarks', value: summary.remarks, displayValue: summary.remarks, kind: 'remarks' }
    ]
  };
}

function stockSummaryDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return cleanText(value);
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'Asia/Kolkata'
  }).format(date);
}

function stockSummaryMetadata(selectedDealer = {}, selectedAudit = {}, query = {}) {
  const audit = selectedAudit || {};
  const dealer = selectedDealer || {};
  const brand = firstPresent(audit.brand, dealer.brand, '');
  const dealerName = firstPresent(query.dealerName, audit.dealerName, dealer.dealerName, '');
  const dealership = dealerName ? `${dealerName}${brand ? ` (${brand})` : ''}` : '';
  return [
    { label: 'Dealership Name', value: dealership },
    { label: 'Brand', value: brand || '' },
    { label: 'Location', value: firstPresent(audit.location, dealer.location, '') || '' },
    { label: 'Audit Start Date', value: stockSummaryDate(firstPresent(audit.auditStartDate, dealer.auditStartDate, query.from)) },
    { label: 'Audit End Date', value: stockSummaryDate(firstPresent(audit.auditClosedDate, dealer.auditClosedDate, query.to)) },
    { label: 'Audit Completed By', value: firstPresent(audit.completedBy, '') || '' },
    { label: 'SPM Name', value: firstPresent(audit.spmName, dealer.spmName, '') || '' },
    { label: 'General Manager', value: firstPresent(audit.generalManager, dealer.generalManager, '') || '' },
    { label: 'Auditer Name', value: firstPresent(audit.auditorName, dealer.auditorName, '') || '' }
  ];
}

async function buildStockSummaryReport(query = {}, providedPartwise = null) {
  query = normalizeReportQuery(query);
  const dealerCode = query.dealerCode;
  const partwise = providedPartwise || await cachedBuildPartwiseInventoryAuditReport({ ...query, showFullMasterWithZeroScan: 'on' });
  const rows = partwise.rows.filter((row) => stockSummaryRowMatchesFilters(row, query));
  const valuationSummary = summarizeAuditValuation(rows, { stockUploadPresent: partwise.valuationSummary?.reconciliationComplete });
  const selectedDealer = partwise.selectedDealer || null;
  const selectedAudit = partwise.selectedAudit || null;
  const matrixRows = stockSummaryMatrixRows(rows);
  const grandTotal = stockSummaryGrandTotal(matrixRows);
  const applyStockValues = (target, input) => {
    const valuation = summarizeAuditValuation(input);
    Object.assign(target, { dmsValue: valuation.totalDmsDlcValue, physicalValue: valuation.totalPhysicalDlcValue,
      shortValue: valuation.totalShortValue, excessValue: valuation.totalExcessValue,
      netDifference: valuation.totalVarianceDlcValue, valuationComplete: valuation.valuationComplete });
  };
  matrixRows.forEach(row => applyStockValues(row, rows.filter(part => stockSummaryCategory(part) === row.category)));
  applyStockValues(grandTotal, rows);
  const footerTotals = stockSummaryFooterTotals(rows);
  const footer = {
    damagedItemsValue: footerTotals.damagedItemsValue,
    manualContribution: footerTotals.manualContribution,
    totalShortValue: footerTotals.totalShortValue,
    totalExcessValue: footerTotals.totalExcessValue,
    netDiff: footerTotals.netDiff,
    undefinedItemsDeadline: '',
    undefinedItemsDeadlineValue: stockSummaryUndefinedDeadLineValue(rows),
    damagedItemsDeadline: ''
  };
  const reconciliationSummary = stockSummaryReconciliationSummary(rows, grandTotal, footer);
  const reconciliationAmounts = {
    'DMS Stock Value': valuationSummary.totalDmsDlcValue,
    'Actual Physical Stock Value': valuationSummary.totalPhysicalDlcValue,
    'Variance Value': valuationSummary.totalVarianceDlcValue,
    'Shortages Identified': valuationSummary.totalShortValue,
    'Excess Stock Identified': valuationSummary.totalExcessValue,
    'FINAL NET DIFFERENCE': valuationSummary.totalVarianceDlcValue
  };
  reconciliationSummary.rows.forEach(row => {
    if (Object.hasOwn(reconciliationAmounts, row.label)) {
      row.value = reconciliationAmounts[row.label];
      row.displayValue = stockSummaryAmountText(row.value);
    }
  });
  footer.undefinedItemsDeadline = reconciliationSummary.undefinedDeadLineItems;
  const metadata = stockSummaryMetadata(selectedDealer, selectedAudit, query);
  const sections = {
    title: STOCK_SUMMARY_TITLE,
    metadata,
    rows: matrixRows,
    grandTotal,
    footer,
    reconciliationSummary
  };
  const summary = {
    title: STOCK_SUMMARY_TITLE,
    metadata,
    footer,
    reconciliationSummary,
    generatedAt: formatIstDateTime(new Date()),
    dealerName: query.dealerName || (selectedDealer ? selectedDealer.dealerName : ''),
    dealerCode,
    auditId: selectedAudit ? selectedAudit.auditId : (query.auditId || ''),
    auditDate: stockSummaryDate(firstPresent(selectedAudit && selectedAudit.auditStartDate, selectedDealer && selectedDealer.auditStartDate, query.from)),
    productCategory: query.productCategory || query.category || 'All',
    model: query.model || 'All',
    year: query.year || 'All',
    totalSkuCount: rows.length,
    totalStockRows: rows.filter((row) => stockSummarySystemQty(row) !== 0).length,
    totalPhysicalParts: rows.filter((row) => stockSummaryPhysicalQty(row) !== 0).length,
    dmsStockValue: grandTotal.dmsValue,
    actualPhysicalStockValue: grandTotal.physicalValue,
    varianceValue: reconciliationSummary.varianceValue,
    actualStockValueDLC: grandTotal.physicalValue,
    dmsStockValueDLC: grandTotal.dmsValue,
    damagedItemsValue: footer.damagedItemsValue,
    manualContribution: footer.manualContribution,
    totalShortValue: footer.totalShortValue,
    totalExcessValue: footer.totalExcessValue,
    netDiff: footer.netDiff,
    status: reconciliationSummary.status,
    remarks: reconciliationSummary.remarks,
    pricingCoverage: partwise.pricingCoverage || null,
    pricingIssues: partwise.pricingIssues || [],
    valuationSummary,
    valuationComplete: valuationSummary.valuationComplete,
    priceExceptions: valuationSummary.priceExceptions,
    valuationBasis: 'DLC'
  };
  if (!valuationSummary.valuationComplete || !valuationSummary.reconciliationComplete) {
    summary.status = valuationSummary.finalStatus;
    summary.remarks = 'Resolve the Price Exceptions before certifying reconciliation.';
    reconciliationSummary.status = summary.status;
    reconciliationSummary.remarks = summary.remarks;
    reconciliationSummary.rows.filter(row => row.kind === 'status' || row.kind === 'remarks').forEach(row => {
      row.value = row.kind === 'status' ? summary.status : summary.remarks;
      row.displayValue = row.value;
    });
  }
  Object.assign(summary, { dmsStockValue: valuationSummary.totalDmsDlcValue,
    dmsStockValueDLC: valuationSummary.totalDmsDlcValue, actualStockValueDLC: valuationSummary.totalPhysicalDlcValue,
    dmsStockValueMRP: valuationSummary.totalDmsMrpValue, actualStockValueMRP: valuationSummary.totalPhysicalMrpValue,
    totalShortValue: valuationSummary.totalShortValue, totalExcessValue: valuationSummary.totalExcessValue,
    netDiff: valuationSummary.totalVarianceDlcValue });
  return { rows: matrixRows.concat([grandTotal]), columns: stockSummaryColumns(), sections, summary, detailRows: rows, selectedDealer, selectedAudit, valuationSummary, priceExceptions: valuationSummary.priceExceptions, message: rows.length ? '' : 'No stock summary data found for selected dealer/filter' };
}

async function validateValuationReports(query = {}, provided = {}) {
  const reportQuery = requireDealerForReport(query);
  const partwise = provided.partwise || await cachedBuildPartwiseInventoryAuditReport(reportQuery);
  const [stockSummary, category] = await Promise.all([
    provided.stockSummary ? Promise.resolve(provided.stockSummary) : (showFullMasterWithZeroScan(reportQuery) ? buildStockSummaryReport(reportQuery, partwise) : cachedBuildStockSummaryReport(reportQuery)),
    provided.category ? Promise.resolve(provided.category) : buildCategoryWiseVarianceSummary(reportQuery, partwise)
  ]);
  const partwiseTotal = stockValuationTotals(partwise.rows).actualDlcTotal;
  const dashboardTotal = stockValuationTotals(partwise.rows).actualDlcTotal;
  // A reconciliation mismatch is useful report metadata, but it must not
  // prevent users from opening or downloading the underlying report.
  const reconciliation = reconcileDlcTotals({
    partwise: partwiseTotal,
    stockSummary: Number(stockSummary.sections && stockSummary.sections.grandTotal ? stockSummary.sections.grandTotal.physicalValue : 0),
    category: Number(category.grandTotal ? category.grandTotal.sumPhysicalValueOnDLC : 0),
    dashboard: dashboardTotal
  });
  const valuation = partwise.valuationSummary || summarizeAuditValuation(partwise.rows);
  return { ...reconciliation, calculationTotalsMatch: reconciliation.passed,
    passed: reconciliation.passed && valuation.valuationComplete && valuation.reconciliationComplete,
    valuationComplete: valuation.valuationComplete,
    priceMissingParts: valuation.priceMissingParts,
    message: !valuation.reconciliationComplete ? 'Uploaded DMS stock required before reconciliation can be certified'
      : valuation.valuationComplete ? reconciliation.message : 'PRICE MISSING — valuation is incomplete; known subtotals are available for review' };
}

function addStockSummarySheet(workbook, data, options = {}) {
  const sheet = workbook.addWorksheet('Stock Summary');
  sheet.columns = [
    { width: 22 }, { width: 15 }, { width: 11 }, { width: 12 },
    { width: 15 }, { width: 11 }, { width: 12 }, { width: 14 },
    { width: 11 }, { width: 14 }, { width: 11 }, { width: 14 }
  ];
  const currencyFormat = '₹ #,##0.00;[Red]-₹ #,##0.00';
  const theme = {
    title: 'FF1F4E78',
    titleText: 'FFFFFFFF',
    subtitle: 'FFDCEEFF',
    subtitleText: 'FF1F4E78',
    sectionBlue: 'FFDCEEFF',
    sectionGreen: 'FFD9EAD3',
    sectionGold: 'FFF4E3B2',
    sectionGrey: 'FFF3F5F7',
    value: 'FFFFFFFF',
    warningFill: 'FFFBE4D5',
    border: 'FFD0D7DE',
    text: 'FF1F2937',
    success: 'FF166534',
    warning: 'FF9A3412',
    danger: 'FFB91C1C',
    muted: 'FF64748B'
  };
  const border = {
    top: { style: 'thin', color: { argb: theme.border } },
    left: { style: 'thin', color: { argb: theme.border } },
    bottom: { style: 'thin', color: { argb: theme.border } },
    right: { style: 'thin', color: { argb: theme.border } }
  };
  const center = { vertical: 'middle', horizontal: 'center', wrapText: true };
  const left = { vertical: 'middle', horizontal: 'left', wrapText: true };
  const right = { vertical: 'middle', horizontal: 'right', wrapText: true };
  const numberKeys = stockSummaryColumns().filter((column) => column.key !== 'category').map((column) => column.key);
  const currencyKeys = new Set(['dmsValue', 'physicalValue', 'excessValue', 'shortValue', 'netDifference']);
  const canonical = options.canonicalContext || {};
  const canonicalTotals = canonical.totals || {};
  const generatedAt = options.generatedAt || data.summary?.generatedAt || '';
  const applyRange = (startRow, endRow, startCol = 1, endCol = 12) => {
    for (let rowNumber = startRow; rowNumber <= endRow; rowNumber += 1) {
      for (let colNumber = startCol; colNumber <= endCol; colNumber += 1) {
        const cell = sheet.getCell(rowNumber, colNumber);
        cell.border = border;
        cell.alignment = center;
      }
    }
  };
  const setFill = (rowNumber, startCol, endCol, fill, font = {}) => {
    for (let colNumber = startCol; colNumber <= endCol; colNumber += 1) {
      const cell = sheet.getCell(rowNumber, colNumber);
      cell.fill = fill;
      cell.font = { name: 'Calibri', size: 10, color: { argb: theme.text }, ...font };
    }
  };
  const setNumber = (rowNumber, colNumber, value, isCurrency = false) => {
    const cell = sheet.getCell(rowNumber, colNumber);
    cell.value = value === null ? 'PRICE MISSING' : Number(value || 0);
    cell.numFmt = isCurrency ? currencyFormat : '#,##0';
    cell.alignment = isCurrency ? right : center;
  };

  sheet.mergeCells('A1:C2');
  sheet.getCell('A1').value = '';
  setFill(1, 1, 3, { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } }, { bold: true, size: 12, color: { argb: theme.title } });
  sheet.getCell('A1').alignment = center;
  sheet.getRow(1).height = 28;
  sheet.getRow(2).height = 22;
  const logoId = getDakshReportLogoId(sheet.workbook);
  if (logoId !== null) {
    sheet.addImage(logoId, {
      tl: { col: 0.2, row: 0.16 },
      ext: { width: 126, height: 32 }
    });
  }

  sheet.mergeCells('D1:L1');
  sheet.getCell('D1').value = 'Daksh Inventory Solution V2';
  setFill(1, 4, 12, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.title } }, { bold: true, size: 20, color: { argb: theme.titleText } });
  sheet.getCell('D1').alignment = center;

  sheet.mergeCells('D2:L2');
  sheet.getCell('D2').value = data.sections.title || STOCK_SUMMARY_TITLE;
  setFill(2, 4, 12, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.subtitle } }, { bold: true, size: 12, color: { argb: theme.subtitleText } });
  sheet.getCell('D2').alignment = center;

  const metadata = data.sections.metadata || [];
  metadata.forEach((item, index) => {
    const rowNumber = index + 3;
    const isEven = index % 2 === 0;
    sheet.mergeCells(rowNumber, 1, rowNumber, 3);
    sheet.mergeCells(rowNumber, 4, rowNumber, 12);
    sheet.getCell(rowNumber, 1).value = `${item.label || ''} :`;
    sheet.getCell(rowNumber, 4).value = item.value || '';
    sheet.getCell(rowNumber, 1).alignment = { vertical: 'middle', horizontal: 'right', wrapText: true };
    sheet.getCell(rowNumber, 4).alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
    setFill(rowNumber, 1, 3, { type: 'pattern', pattern: 'solid', fgColor: { argb: isEven ? theme.sectionBlue : theme.sectionGrey } }, { bold: true, color: { argb: theme.subtitleText } });
    setFill(rowNumber, 4, 12, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.value } }, { bold: /Dealership Name/i.test(item.label || '') });
    sheet.getCell(rowNumber, 1).font = { name: 'Calibri', size: 10, bold: true, color: { argb: theme.subtitleText } };
    sheet.getCell(rowNumber, 4).font = { name: 'Calibri', size: 10, bold: /Dealership Name/i.test(item.label || ''), color: { argb: theme.text } };
  });

  const reconciliation = data.sections.reconciliationSummary || {};
  const reconciliationRows = Array.isArray(reconciliation.rows) ? reconciliation.rows.map((item) => {
    const label = String(item.label || '');
    const normalized = { ...item };
    if (/DMS Stock Value/i.test(label) && canonicalTotals.totalDmsDlcValue !== undefined) {
      normalized.value = canonicalTotals.totalDmsDlcValue;
      normalized.displayValue = stockSummaryAmountText(canonicalTotals.totalDmsDlcValue);
    }
    if (/Actual Physical Stock Value|Actual Stock Value \(DLC\)|Total Inventory Value/i.test(label) && canonicalTotals.totalPhysicalDlcValue !== undefined) {
      normalized.value = canonicalTotals.totalPhysicalDlcValue;
      normalized.displayValue = stockSummaryAmountText(canonicalTotals.totalPhysicalDlcValue);
    }
    if (/Variance Value|Net Difference/i.test(label) && canonicalTotals.netDifference !== undefined) {
      normalized.value = canonicalTotals.netDifference;
      normalized.displayValue = stockSummaryAmountTextSigned(canonicalTotals.netDifference);
    }
    if (/Shortages Identified|Total Shortage Value/i.test(label) && canonicalTotals.totalShortValue !== undefined) {
      normalized.value = canonicalTotals.totalShortValue;
      normalized.displayValue = stockSummaryAmountText(canonicalTotals.totalShortValue);
    }
    if (/Excess Stock Identified|Total Excess Value/i.test(label) && canonicalTotals.totalExcessValue !== undefined) {
      normalized.value = canonicalTotals.totalExcessValue;
      normalized.displayValue = stockSummaryAmountText(canonicalTotals.totalExcessValue);
    }
    return normalized;
  }) : [];
  const serviceRow = metadata.length + 3;
  sheet.mergeCells(serviceRow, 1, serviceRow, 12);
  sheet.getCell(serviceRow, 1).value = 'Inventory Reconciliation Summary';
  setFill(serviceRow, 1, 12, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.sectionGold } }, { bold: true, size: 11, color: { argb: theme.subtitleText } });
  sheet.getCell(serviceRow, 1).alignment = center;

  const reconciliationStart = serviceRow + 1;
  reconciliationRows.forEach((item, index) => {
    const rowNumber = reconciliationStart + index;
    const valueText = String(item.displayValue !== undefined && item.displayValue !== null
      ? item.displayValue
      : item.value === undefined || item.value === null
        ? ''
        : item.value);
    const isStatus = item.kind === 'status';
    const isRemarks = item.kind === 'remarks';
    const isDamage = item.kind === 'damage';
    const isNet = item.kind === 'net' || /net difference|variance/i.test(String(item.label || ''));
    const valueRaw = String(item.value === undefined || item.value === null ? '' : item.value);
    const valueFill = isStatus
      ? theme.sectionGreen
      : isDamage
        ? theme.warningFill
        : isNet && /^-/.test(valueRaw.replace(/[^-\d.]/g, ''))
          ? theme.warningFill
          : isNet
            ? theme.sectionGold
            : isRemarks
              ? theme.sectionGrey
              : theme.value;
    sheet.mergeCells(rowNumber, 1, rowNumber, 4);
    sheet.mergeCells(rowNumber, 5, rowNumber, 12);
    sheet.getCell(rowNumber, 1).value = `${item.label || ''} :`;
    sheet.getCell(rowNumber, 5).value = valueText;
    sheet.getCell(rowNumber, 1).alignment = { vertical: 'middle', horizontal: 'right', wrapText: true };
    sheet.getCell(rowNumber, 5).alignment = { vertical: 'middle', horizontal: isRemarks ? 'left' : 'center', wrapText: true };
    setFill(rowNumber, 1, 4, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.sectionBlue } }, { bold: true, color: { argb: theme.subtitleText } });
    setFill(rowNumber, 5, 12, { type: 'pattern', pattern: 'solid', fgColor: { argb: valueFill } }, {
      bold: true,
      color: isStatus ? theme.success : isDamage || /^-/.test(valueRaw.replace(/[^-\d.]/g, '')) ? theme.danger : theme.text
    });
    if (/variance|net/i.test(String(item.label || ''))) sheet.getCell(rowNumber, 5).numFmt = '0';
    if (isRemarks) sheet.getRow(rowNumber).height = 30;
  });

  const groupRow = reconciliationStart + reconciliationRows.length;
  const subHeadRow = groupRow + 1;
  sheet.mergeCells(groupRow, 1, subHeadRow, 1);
  sheet.getCell(groupRow, 1).value = 'Category';
  sheet.mergeCells(groupRow, 2, groupRow, 4);
  sheet.getCell(groupRow, 2).value = 'DMS Stock';
  sheet.mergeCells(groupRow, 5, groupRow, 7);
  sheet.getCell(groupRow, 5).value = 'Physical Stock as Counted';
  sheet.mergeCells(groupRow, 8, groupRow, 9);
  sheet.getCell(groupRow, 8).value = 'Excess Found';
  sheet.mergeCells(groupRow, 10, groupRow, 11);
  sheet.getCell(groupRow, 10).value = 'Short Found';
  sheet.getCell(groupRow, 12).value = 'Net Difference';
  ['Value', 'Part Lines', 'Quantity', 'Value', 'Part Lines', 'Quantity', 'Value', 'Part Lines', 'Value', 'Part Lines', 'Value']
    .forEach((value, index) => { sheet.getCell(subHeadRow, index + 2).value = value; });
  setFill(groupRow, 1, 1, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.sectionBlue } }, { bold: true, color: { argb: theme.subtitleText } });
  setFill(subHeadRow, 1, 1, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.sectionBlue } }, { bold: true, color: { argb: theme.subtitleText } });
  setFill(groupRow, 2, 4, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.sectionBlue } }, { bold: true, color: { argb: theme.subtitleText } });
  setFill(subHeadRow, 2, 4, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.sectionBlue } }, { bold: true, color: { argb: theme.subtitleText } });
  setFill(groupRow, 5, 7, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.sectionGreen } }, { bold: true, color: { argb: theme.subtitleText } });
  setFill(subHeadRow, 5, 7, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.sectionGreen } }, { bold: true, color: { argb: theme.subtitleText } });
  setFill(groupRow, 8, 9, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.sectionGold } }, { bold: true, color: { argb: theme.subtitleText } });
  setFill(subHeadRow, 8, 9, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.sectionGold } }, { bold: true, color: { argb: theme.subtitleText } });
  setFill(groupRow, 10, 11, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.warningFill } }, { bold: true, color: { argb: theme.subtitleText } });
  setFill(subHeadRow, 10, 11, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.warningFill } }, { bold: true, color: { argb: theme.subtitleText } });
  setFill(groupRow, 12, 12, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.sectionGrey } }, { bold: true, color: { argb: theme.subtitleText } });
  setFill(subHeadRow, 12, 12, { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.sectionGrey } }, { bold: true, color: { argb: theme.subtitleText } });

  const rows = Array.isArray(data.rows) ? data.rows.map((row) => {
    const normalized = { ...row };
    if (row.rowType === 'total' || row.rowType === 'grandTotal') {
      if (canonicalTotals.totalDmsDlcValue !== undefined) normalized.dmsValue = canonicalTotals.totalDmsDlcValue;
      if (canonicalTotals.totalSystemQty !== undefined) normalized.dmsQuantity = canonicalTotals.totalSystemQty;
      if (canonicalTotals.totalPhysicalDlcValue !== undefined) normalized.physicalValue = canonicalTotals.totalPhysicalDlcValue;
      if (canonicalTotals.totalPhysicalQty !== undefined) normalized.physicalQuantity = canonicalTotals.totalPhysicalQty;
      if (canonicalTotals.totalExcessValue !== undefined) normalized.excessValue = canonicalTotals.totalExcessValue;
      if (canonicalTotals.totalShortValue !== undefined) normalized.shortValue = canonicalTotals.totalShortValue;
      if (canonicalTotals.netDifference !== undefined) normalized.netDifference = canonicalTotals.netDifference;
    }
    return normalized;
  }) : [];
  const dataStartRow = subHeadRow + 1;
  rows.forEach((row, rowIndex) => {
    const rowNumber = dataStartRow + rowIndex;
    const isTotal = row.rowType === 'total' || row.rowType === 'grandTotal';
    const rowFill = isTotal ? theme.sectionGreen : rowIndex % 2 === 0 ? theme.value : theme.sectionGrey;
    sheet.getCell(rowNumber, 1).value = row.category;
    sheet.getCell(rowNumber, 1).alignment = left;
    numberKeys.forEach((key, index) => setNumber(rowNumber, index + 2, row[key], currencyKeys.has(key)));
    setFill(rowNumber, 1, 12, { type: 'pattern', pattern: 'solid', fgColor: { argb: rowFill } }, { bold: isTotal, color: { argb: isTotal ? theme.success : theme.text } });
    sheet.getCell(rowNumber, 1).font = { name: 'Calibri', size: 10, bold: true, color: { argb: isTotal ? theme.success : theme.text } };
  });

  applyRange(1, dataStartRow + rows.length - 1);
  sheet.autoFilter = { from: { row: subHeadRow, column: 1 }, to: { row: dataStartRow + rows.length - 1, column: 12 } };
  sheet.views = [{ state: 'frozen', ySplit: dataStartRow - 1, showGridLines: false }];
  sheet.pageSetup = {
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    orientation: 'landscape',
    paperSize: 9
  };
  sheet.headerFooter = {
    oddFooter: `&LDaksh Inventory Solution V2${generatedAt ? ` | Generated: ${generatedAt}` : ''}&RPage &P of &N`
  };
  return sheet;
}

function movementWiseStockAnalysisColumns() {
  return [
    { header: 'Movement Status', key: 'movementStatus', width: 20 },
    { header: 'Part Number', key: 'partNumber', width: 18 },
    { header: 'Part Description', key: 'partDescription', width: 34 },
    { header: 'Product Category', key: 'productCategory', width: 22 },
    { header: 'DMS Stock', key: 'dmsStock', width: 12 },
    { header: 'Actual Scanned Stock', key: 'actualStock', width: 20 },
    { header: 'Variance', key: 'variance', width: 12 },
    { header: 'Reconciliation Status', key: 'reconciliationStatus', width: 22 },
    { header: 'MRP', key: 'mrp', width: 12 },
    { header: 'DLP', key: 'dlp', width: 12 },
    { header: 'Stock Value', key: 'stockValue', width: 16 },
    { header: 'Bin Location', key: 'binLocation', width: 28 },
    { header: 'Movement Code A', key: 'movementCodeA', width: 16 },
    { header: 'Movement Code B', key: 'movementCodeB', width: 16 },
    { header: 'Average Demand', key: 'averageDemand', width: 16 },
    { header: 'Forecast', key: 'forecast', width: 12 },
    { header: 'Safety Stock', key: 'safetyStock', width: 14 },
    { header: 'ROP', key: 'rop', width: 10 }
  ];
}

function movementWiseStockAnalysisSummaryRows(summary = {}) {
  return [
    ['Total Parts', summary.totalParts || summary.totalRows || 0],
    ['Fast Moving Parts', summary.fastMovingParts || summary.fastMovingCount || 0],
    ['Slow Moving Parts', summary.slowMovingParts || summary.slowMovingCount || 0],
    ['Dead Stock Parts', summary.deadStockParts || summary.deadStockCount || 0],
    ['Critical Shortage Parts', summary.criticalShortageParts || summary.criticalShortageCount || 0],
    ['Excess Stock Parts', summary.excessStockParts || summary.excessStockCount || 0],
    ['Total Stock Value', summary.totalStockValue || 0],
    ['Dead Stock Value', summary.deadStockValue || summary.totalDeadStockValue || 0],
    ['Excess Stock Value', summary.excessStockValue || summary.totalExcessStockValue || 0]
  ];
}

async function movementWiseStockAnalysisQuery(payload = {}) {
  const query = requireDealerForReport(payload);
  query.auditId = reportQueryValue(payload.auditId || payload.audit || query.auditId || '');
  if (String(query.auditId || '').trim().toLowerCase() === 'active') query.auditId = '';
  query.movementStatus = reportQueryValue(payload.movementStatus || query.movementStatus || '');
  if (!query.auditId) {
    const [dealer, activeAudit] = await Promise.all([
      Dealer.findOne({ dealerCode: query.dealerCode }).lean().catch(() => null),
      getActiveAudit({ dealerCode: query.dealerCode }).catch(() => null)
    ]);
    query.auditId = cleanText((dealer && dealer.currentAuditId) || (activeAudit && activeAudit.auditId) || '');
    if (!query.auditId) {
      const latestAudit = await Audit.findOne({ dealerCode: query.dealerCode })
        .sort({ auditStartDate: -1, createdAt: -1 })
        .select('auditId')
        .lean()
        .catch(() => null);
      query.auditId = cleanText(latestAudit && latestAudit.auditId);
    }
  }
  if (!query.auditId) {
    const error = new Error('Active Audit ID is required for Movement Wise Stock Analysis Report');
    error.statusCode = 400;
    throw error;
  }
  return query;
}

function styleMovementWiseStockSheet(sheet, headerRowNumber) {
  const title = sheet.getCell(1, 1);
  title.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 14 };
  title.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153A5B' } };
  title.alignment = { vertical: 'middle', horizontal: 'center' };
  const header = sheet.getRow(headerRowNumber);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153A5B' } };
  header.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  sheet.views = [{ state: 'frozen', ySplit: headerRowNumber }];
  sheet.autoFilter = {
    from: { row: headerRowNumber, column: 1 },
    to: { row: headerRowNumber, column: sheet.columnCount }
  };
  sheet.eachRow((row) => {
    row.eachCell((cell) => {
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
    });
  });
}

function addMovementWiseStockAnalysisSheet(workbook, data = {}) {
  const columns = movementWiseStockAnalysisColumns();
  const rows = data.rows || [];
  const summary = data.summary || {};
  const sheet = workbook.addWorksheet('Movement Stock Analysis');
  columns.forEach((column, index) => {
    sheet.getColumn(index + 1).width = column.width || 18;
  });
  sheet.mergeCells(1, 1, 1, columns.length);
  sheet.getCell(1, 1).value = 'Movement Wise Stock Analysis Report';
  sheet.getRow(1).height = 24;
  sheet.getCell(2, 1).value = 'Dealer Code';
  sheet.getCell(2, 2).value = summary.dealerCode || data.dealerCode || '';
  sheet.getCell(2, 4).value = 'Active Audit ID';
  sheet.getCell(2, 5).value = summary.auditId || data.auditId || '';
  const summaryRows = movementWiseStockAnalysisSummaryRows(summary);
  let rowNumber = 4;
  summaryRows.forEach(([metric, value]) => {
    const row = sheet.getRow(rowNumber);
    row.getCell(1).value = metric;
    row.getCell(2).value = value;
    row.getCell(1).font = { bold: true };
    rowNumber += 1;
  });
  rowNumber += 1;
  const headerRowNumber = rowNumber;
  const headerRow = sheet.getRow(headerRowNumber);
  columns.forEach((column, index) => {
    headerRow.getCell(index + 1).value = column.header;
  });
  rows.forEach((item) => {
    rowNumber += 1;
    const row = sheet.getRow(rowNumber);
    columns.forEach((column, index) => {
      row.getCell(index + 1).value = item[column.key] === undefined || item[column.key] === null ? '' : item[column.key];
    });
  });
  styleMovementWiseStockSheet(sheet, headerRowNumber);
  return sheet;
}

async function sendMovementWiseStockAnalysisWorkbook(res, data = {}, query = {}) {
  return sendCachedDownload(res, 'report-download', {
    ...query,
    reportType: 'movement_wise_stock_analysis',
    downloadType: 'xlsx'
  }, async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Daksh Inventory v2';
    workbook.created = new Date();
    addMovementWiseStockAnalysisSheet(workbook, data);
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }, {
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    contentDisposition: 'attachment; filename="Movement_Wise_Stock_Analysis_Report.xlsx"'
  });
}

function buildMovementWiseStockAnalysisPdfBuffer(data, query) {
  const columns = selectedReportColumns(movementWiseStockAnalysisColumns(), query);
  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a3' });
  doc.setFontSize(14);
  doc.text('MOVEMENT WISE STOCK ANALYSIS REPORT', 24, 28);
  autoTable(doc, {
    startY: 44,
    head: [['Metric', 'Value']],
    body: movementWiseStockAnalysisSummaryRows(data.summary || {}),
    styles: { fontSize: 8 },
    margin: { left: 12, right: 12 }
  });
  autoTable(doc, {
    startY: doc.lastAutoTable.finalY + 12,
    head: [columns.map(column => column.header)],
    body: (data.rows || []).map(row => columns.map(column => String(row[column.key] ?? ''))),
    styles: { fontSize: 5, cellPadding: 1.5, overflow: 'linebreak' },
    headStyles: { fillColor: [21, 58, 91] },
    margin: { left: 12, right: 12 }
  });
  return Buffer.from(doc.output('arraybuffer'));
}

router.get('/movement_wise_stock_analysis', auth.requireAuth, async (req, res) => {
  try {
    const reportQuery = await movementWiseStockAnalysisQuery(req.query);
    const data = await reconciliationRoute.buildMovementAnalysisReport(reportQuery);
    const reconciliation = await validateValuationReports(reportQuery);
    const columns = movementWiseStockAnalysisColumns();
    if (req.query.format === 'excel') return sendMovementWiseStockAnalysisWorkbook(res, data, reportQuery);
    if (req.query.format === 'pdf') return sendCachedDownload(res, 'report-download', {
      ...reportQuery, reportType: 'movement_wise_stock_analysis', downloadType: 'pdf'
    }, async () => buildMovementWiseStockAnalysisPdfBuffer(data, req.query), {
      contentType: 'application/pdf',
      contentDisposition: 'attachment; filename="Movement_Wise_Stock_Analysis_Report.pdf"'
    });
    return res.json({
      success: true,
      type: 'movement_wise_stock_analysis',
      title: 'Movement Wise Stock Analysis Report',
      columns: columns.map(({ header, key }) => ({ header, key })),
      rows: data.rows || [],
      sections: data.sections || {},
      summary: data.summary || {},
      reconciliation,
      totalRows: (data.rows || []).length,
      message: data.message
    });
  } catch (error) {
    return res.status(reportErrorStatus(error)).json({ success: false, message: reportErrorMessage(error), reconciliation: error.reconciliation });
  }
});

router.get('/stock-summary', auth.requireAuth, async (req, res) => {
  try {
    const reportQuery = scopedReportQuery(req);
    const data = await cachedBuildStockSummaryReport(reportQuery);
    const detailRows = Array.isArray(data.detailRows) ? data.detailRows : [];
    const categoryPhysicalValue = detailRows.reduce((sum, row) => sum + Number(row.physicalValueOnDlc || 0), 0);
    const reconciliation = await validateValuationReports(reportQuery, {
      stockSummary: data,
      partwise: { rows: detailRows },
      category: { grandTotal: { sumPhysicalValueOnDLC: money(categoryPhysicalValue) } }
    });
    if (req.query.format === 'excel') {
      return sendCachedDownload(res, 'report-download', {
        ...reportQuery,
        reportType: 'stock-summary',
        downloadType: 'excel'
      }, async () => {
        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'Daksh Inventory v2';
        workbook.created = new Date();
        addStockSummarySheet(workbook, data);
        return Buffer.from(await workbook.xlsx.writeBuffer());
      }, {
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        contentDisposition: 'attachment; filename="Stock_Summary.xlsx"'
      });
    }
    return res.json({
      success: true,
      type: 'stock-summary',
      title: 'Stock Summary',
      columns: data.columns.map(({ header, key }) => ({ header, key })),
      rows: data.rows,
      sections: data.sections,
      summary: data.summary,
      reconciliation,
      totalRows: data.rows.length,
      message: data.message
    });
  } catch (error) {
    return res.status(reportErrorStatus(error)).json({ success: false, message: reportErrorMessage(error), reconciliation: error.reconciliation });
  }
});

router.get('/category-wise-variance-summary', auth.requireAuth, async (req, res) => {
  try {
    const reportQuery = scopedReportQuery(req);
    const data = await cachedBuildCategoryWiseVarianceSummary(reportQuery);
    const reconciliation = await validateValuationReports(reportQuery, { category: data });
    if (req.query.format === 'excel') {
      if (hasRequestedReportColumns(req.query)) {
        const exportRows = data.rows.concat([{ productCategory: 'Grand Total', action: '', ...data.grandTotal, rowType: 'grandTotal' }]);
        return sendSelectedColumnsWorkbook(res, 'Category_Wise_Variance_Summary.xlsx', 'Category Wise Variance Summary', categoryVarianceColumns(), exportRows, reportQuery);
      }
      return sendCachedDownload(res, 'report-download', {
        ...reportQuery,
        reportType: 'category-wise-variance-summary',
        downloadType: 'excel'
      }, async () => {
        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'Daksh Inventory v2';
        workbook.created = new Date();
        addCategoryWiseVarianceSheet(workbook, data);
        return Buffer.from(await workbook.xlsx.writeBuffer());
      }, {
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        contentDisposition: 'attachment; filename="Category_Wise_Variance_Summary.xlsx"'
      });
    }
    if (req.query.format === 'pdf') {
      return sendCachedDownload(res, 'report-download', {
        ...reportQuery,
        reportType: 'category-wise-variance-summary',
        downloadType: 'pdf'
      }, async () => buildCategoryWiseVariancePdfBuffer(data), {
        contentType: 'application/pdf',
        contentDisposition: 'attachment; filename="Category_Wise_Variance_Summary.pdf"'
      });
    }
    return res.json({
      success: true,
      type: 'category-wise-variance-summary',
      title: 'Category Wise Variance Summary',
      columns: categoryVarianceColumns().map(({ header, key }) => ({ header, key })),
      rows: data.rows,
      grandTotal: data.grandTotal,
      validationLog: data.validationLog,
      summary: data.summary,
      reconciliation,
      totalRows: data.rows.length,
      message: data.rows.length ? '' : 'No report data found for selected filter'
    });
  } catch (error) {
    return res.status(reportErrorStatus(error)).json({ success: false, message: reportErrorMessage(error), reconciliation: error.reconciliation });
  }
});

router.get('/partwise-inventory-audit', auth.requireAuth, async (req, res) => {
  try {
    const reportQuery = scopedReportQuery(req);
    const data = await cachedBuildPartwiseInventoryAuditReport(reportQuery);
    const reconciliation = await validateValuationReports(reportQuery, { partwise: data });
    if (req.query.format === 'excel') {
      if (hasRequestedReportColumns(reportQuery)) {
        return sendSelectedPartwiseInventoryAuditWorkbook(res, data, reportQuery);
      }
      return sendCachedDownload(res, 'report-download', {
        ...reportQuery,
        reportType: 'partwise-inventory-audit',
        downloadType: 'excel',
        exportFormatVersion: 'current-physical-pink-v1'
      }, async () => {
        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'Daksh Inventory v2';
        workbook.created = new Date();
        await addPartwiseInventoryAuditSheet(workbook, data);
        return Buffer.from(await workbook.xlsx.writeBuffer());
      }, {
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        contentDisposition: 'attachment; filename="Part_Inventory_Audit_Report.xlsx"'
      });
    }
    if (req.query.format === 'pdf') {
      return sendCachedDownload(res, 'report-download', {
        ...reportQuery,
        reportType: 'partwise-inventory-audit',
        downloadType: 'pdf'
      }, async () => buildPartwiseInventoryAuditPdfBuffer(data), {
        contentType: 'application/pdf',
        contentDisposition: 'attachment; filename="Part_Inventory_Audit_Report.pdf"'
      });
    }
    return res.json({
      success: true,
      type: 'partwise-inventory-audit',
      title: 'PART INVENTORY AUDIT REPORT',
      columns: data.columns.map(({ header, key }) => ({ header, key })),
      rows: data.rows,
      summary: data.summary,
      validationLog: data.validationLog,
      reconciliation,
      totalRows: data.rows.length,
      message: data.rows.length ? '' : 'No report data found for selected filter'
    });
  } catch (error) {
    return res.status(reportErrorStatus(error)).json({ success: false, message: reportErrorMessage(error), reconciliation: error.reconciliation });
  }
});

async function handlePartwiseVarianceReport(req, res, varianceType, title, type = varianceType) {
  try {
    const forceFullMaster = ['short', 'not-scanned', 'non-moving'].includes(varianceType);
    const reportQuery = requireDealerForReport({
      ...req.query,
      varianceType,
      showFullMasterWithZeroScan: forceFullMaster ? 'on' : req.query.showFullMasterWithZeroScan
    });
    const data = await cachedBuildPartwiseInventoryAuditReport(reportQuery);
    const reconciliation = await validateValuationReports(reportQuery, { partwise: data });
    const fileBase = title.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '') || 'Report';
    if (req.query.format === 'excel') {
      return sendSelectedColumnsWorkbook(res, `${fileBase}.xlsx`, title, data.columns, data.rows, reportQuery);
    }
    if (req.query.format === 'pdf') {
      return sendCachedDownload(res, 'report-download', {
        ...reportQuery,
        reportType: type || varianceType,
        downloadType: 'pdf',
        title
      }, async () => buildPartwiseInventoryAuditPdfBuffer({ ...data, summary: { ...data.summary, title } }), {
        contentType: 'application/pdf',
        contentDisposition: `attachment; filename="${fileBase}.pdf"`
      });
    }
    return res.json({
      success: true,
      type,
      title,
      columns: data.columns.map(({ header, key }) => ({ header, key })),
      rows: data.rows,
      summary: data.summary,
      validationLog: data.validationLog,
      reconciliation,
      totalRows: data.rows.length,
      message: data.rows.length ? '' : 'No report data found for selected filter'
    });
  } catch (error) {
    return res.status(reportErrorStatus(error)).json({ success: false, message: reportErrorMessage(error), reconciliation: error.reconciliation });
  }
}

router.get('/short', auth.requireAuth, (req, res) => handlePartwiseVarianceReport(req, res, 'short', 'Short Report', 'short'));
router.get('/excess', auth.requireAuth, (req, res) => handlePartwiseVarianceReport(req, res, 'excess', 'Excess Report', 'excess'));
router.get('/damage', auth.requireAuth, (req, res) => handlePartwiseVarianceReport(req, res, 'damage', 'Damage Report', 'damage'));

router.post('/partwise-inventory-audit/email', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const to = String(req.body.to || req.body.email || '').trim();
    const cc = String(req.body.cc || '').trim();
    const attachmentType = String(req.body.attachmentType || 'Excel').toLowerCase();
    if (!to) return res.status(400).json({ success: false, message: 'Email To is required' });
    if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
      return res.status(400).json({ success: false, message: 'SMTP_USER and SMTP_PASS must be configured in .env' });
    }

    const reportFilters = requireDealerForReport(req.body.filters || {});
    const data = await cachedBuildPartwiseInventoryAuditReport(reportFilters);
    await validateValuationReports(reportFilters, { partwise: data });
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Daksh Inventory v2';
    workbook.created = new Date();
    await addPartwiseInventoryAuditSheet(workbook, data);
    const attachments = [];
    if (attachmentType === 'excel' || attachmentType === 'both') {
      attachments.push({ filename: 'Partwise_Inventory_Audit_Report.xlsx', content: Buffer.from(await workbook.xlsx.writeBuffer()) });
    }
    if (attachmentType === 'pdf' || attachmentType === 'both') {
      attachments.push({ filename: 'Partwise_Inventory_Audit_Report.pdf', content: buildPartwiseInventoryAuditPdfBuffer(data) });
    }
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT || 587) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
    await transporter.sendMail({
      from: process.env.REPORT_EMAIL || process.env.SMTP_USER,
      to,
      cc: cc || undefined,
      subject: req.body.subject || 'Daksh Inventory - PART INVENTORY AUDIT REPORT',
      text: req.body.message || 'Please find attached the PART INVENTORY AUDIT REPORT.',
      attachments
    });
    return res.json({ success: true, message: 'Report email sent' });
  } catch (error) {
    return res.status(reportErrorStatus(error)).json({ success: false, message: reportErrorMessage(error) });
  }
});

router.get('/data', auth.requireAuth, async (req, res) => {
  try {
    const reportQuery = scopedReportQuery(req);
    const page = Math.max(1, Number.parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(1000, Math.max(25, Number.parseInt(req.query.limit || '250', 10) || 250));
    const skip = (page - 1) * limit;
    const data = await cachedBuildReportData(reportQuery);
    const finalRows = data.finalRows || [];
    const rawLogRows = data.rawLogRows || [];
    res.json({
      success: true,
      summary: {
        ...data.summary[0],
        visibleRows: finalRows.length,
        pageRows: finalRows.slice(skip, skip + limit).length
      },
      finalRows: finalRows.slice(skip, skip + limit),
      categoryRows: data.categoryRows,
      rawLogRows: rawLogRows.slice(skip, skip + limit),
      totalRows: finalRows.length,
      pagination: {
        page,
        limit,
        skip,
        totalRows: finalRows.length,
        totalPages: Math.max(1, Math.ceil(finalRows.length / limit))
      }
    });
  } catch (error) {
    res.status(reportErrorStatus(error)).json({ success: false, message: reportErrorMessage(error) });
  }
});

router.get('/parts-inventory-refresh-template.csv', auth.requireAuth, async (req, res) => {
  try {
    const reportQuery = scopedReportQuery(req);
    const rows = await cachedBuildPartsInventoryRefreshRows(reportQuery);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="Parts_Inventory_Refresh_Template.csv"');
    res.send(partsInventoryRefreshCsv(rows));
  } catch (error) {
    res.status(reportErrorStatus(error)).json({ success: false, message: reportErrorMessage(error) });
  }
});

router.get('/parts-inventory-refresh-template', auth.requireAuth, async (req, res) => {
  try {
    const reportQuery = scopedReportQuery(req);
    const rows = await cachedBuildPartsInventoryRefreshRows(reportQuery);
    const maxBinCount = Math.max(1, ...rows.map((row) => (row.binLocations || []).length));
    const binColumns = Array.from({ length: maxBinCount }, (_, index) => ({
      header: `Bin Loc ${index + 1}`,
      key: `binLocation${index + 1}`
    }));
    const previewRows = rows.map((row) => {
      const record = {
        partNumber: row.partNumber || '',
        quantity: row.quantity || 0,
        qty: row.quantity || 0,
        physicalBinQty: row.physicalBinQty || 0,
        fittedQty: row.fittedQty || 0,
        fittedRegdNo: row.fittedRegdNo || '',
        fittedJobCardNo: row.fittedJobCardNo || ''
      };
      binColumns.forEach((column, index) => {
        record[column.key] = (row.binLocations || [])[index] || '';
      });
      return record;
    });
    const columns = [
      { header: 'Part Number', key: 'partNumber' },
      { header: 'Qty', key: 'qty' },
      { header: 'Physical Bin Qty', key: 'physicalBinQty' },
      { header: 'Fitted Qty', key: 'fittedQty' },
      { header: 'Fitted Regd No', key: 'fittedRegdNo' },
      { header: 'Fitted Job Card No', key: 'fittedJobCardNo' },
      ...binColumns
    ];
    if (req.query.format === 'excel') {
      return sendSelectedColumnsWorkbook(
        res,
        'Parts_Inventory_Refresh_Template.xlsx',
        'Parts Inventory Refresh',
        columns,
        previewRows,
        reportQuery
      );
    }
    res.json({
      success: true,
      type: 'parts-inventory-refresh-template',
      title: 'Part Inventory Refresh Template',
      summary: { rows: previewRows.length },
      columns,
      rows: previewRows,
      totalRows: previewRows.length,
      message: previewRows.length ? '' : 'No scan data found for selected filter'
    });
  } catch (error) {
    res.status(reportErrorStatus(error)).json({ success: false, message: reportErrorMessage(error) });
  }
});

router.get('/full', auth.requireAuth, async (req, res) => {
  try {
    const reportQuery = scopedReportQuery(req);
    return sendCachedDownload(res, 'report-download', {
      ...reportQuery,
      reportType: 'full',
      downloadType: 'excel'
    }, async () => {
      const { workbook } = await createWorkbook(reportQuery);
      return Buffer.from(await workbook.xlsx.writeBuffer());
    }, {
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      contentDisposition: 'attachment; filename="Daksh_Inventory_Full_Report.xlsx"'
    });
  } catch (error) {
    res.status(reportErrorStatus(error)).json({ success: false, message: reportErrorMessage(error) });
  }
});

router.get('/full.csv', auth.requireAuth, async (req, res) => {
  try {
    const reportQuery = scopedReportQuery(req);
    const data = await cachedBuildReportData(reportQuery);
    return sendCachedDownload(res, 'report-download', {
      ...reportQuery,
      reportType: 'full',
      downloadType: 'csv'
    }, async () => finalReportCsv(data.finalRows || []), {
      contentType: 'text/csv; charset=utf-8',
      contentDisposition: 'attachment; filename="Daksh_Inventory_Full_Report.csv"'
    });
  } catch (error) {
    res.status(reportErrorStatus(error)).json({ success: false, message: reportErrorMessage(error) });
  }
});

router.get('/pdf', auth.requireAuth, async (req, res) => {
  try {
    const reportQuery = scopedReportQuery(req);
    const data = await cachedBuildReportData(reportQuery);
    return sendCachedDownload(res, 'report-download', {
      ...reportQuery,
      reportType: 'full',
      downloadType: 'pdf'
    }, async () => {
      const doc = new jsPDF({ orientation: 'landscape' });
      doc.addImage(DAKSH_REPORT_LOGO_BUFFER, 'PNG', 14, 8, 72, 18);
      doc.setFontSize(15);
      doc.text('Daksh Inventory v2 - Inventory Audit Report', 92, 16);
      doc.setFontSize(9);
      doc.text(`Generated: ${formatIstDateTime(new Date())}`, 92, 23);
      const body = data.finalRows.map((row) => [
        row.partNumber || row.partNo,
        row.partDescription || row.partName,
        displayCategory(row.productCategory || ''),
        row.mrp ?? '',
        row.dlc ?? '',
        row.pricingStatus || '',
        row.pricingSource || '',
        row.latestMrpEffectiveDate || '',
        row.systemQty,
        row.physicalQty,
        row.fittedQty || 0,
        row.varianceQty ?? row.differenceQty ?? 0,
        row.physicalValueOnMrp ?? row.physicalMrpValue ?? 0,
        row.systemValueOnMrp ?? row.systemMrpValue ?? 0,
        row.varianceValueOnMrp ?? row.varianceOnMrp ?? row.differenceMrpValue ?? 0,
        row.inventoryRiskStatus || row.status,
        row.actionRemarks || row.action || ''
      ]);
      autoTable(doc, {
        head: [['Part Number', 'Part Description', 'Product Category', 'MRP', 'DLC', 'Pricing Status', 'Pricing Source', 'Latest MRP Effective Date', 'System Qty', 'Physical Qty', 'Fitted Qty', 'Variance Qty', 'Physical Value on MRP', 'System Value on MRP', 'Variance Value on MRP', 'Inventory Risk Status', 'Action / Remarks']],
        body,
        startY: 30,
        styles: { fontSize: 7, cellPadding: 2 },
        headStyles: { fillColor: [21, 58, 91] }
      });
      return Buffer.from(doc.output('arraybuffer'));
    }, {
      contentType: 'application/pdf',
      contentDisposition: 'attachment; filename="Daksh_Inventory_Report.pdf"'
    });
  } catch (error) {
    res.status(reportErrorStatus(error)).json({ success: false, message: reportErrorMessage(error) });
  }
});

router.post('/email', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const to = String(req.body.email || '').trim();
    if (!to) {
      return res.status(400).json({ success: false, message: 'Dealer email is required' });
    }
    if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
      return res.status(400).json({ success: false, message: 'SMTP_USER and SMTP_PASS must be configured in .env' });
    }

    const reportFilters = requireDealerForReport(req.body.filters || {});
    const { workbook } = await createWorkbook(reportFilters);
    const buffer = await workbook.xlsx.writeBuffer();
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT || 587) === 465,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    });

    await transporter.sendMail({
      from: process.env.REPORT_EMAIL || process.env.SMTP_USER,
      to,
      subject: 'Daksh Inventory v2 Audit Report',
      text: 'Please find the Daksh Inventory v2 full audit report attached.',
      attachments: [
        {
          filename: 'Daksh_Inventory_Full_Report.xlsx',
          content: Buffer.from(buffer)
        }
      ]
    });

    res.json({ success: true, message: 'Report email sent' });
  } catch (error) {
    res.status(reportErrorStatus(error)).json({ success: false, message: reportErrorMessage(error) });
  }
});

module.exports = router;
module.exports.buildReportData = cachedBuildReportData;
module.exports.createWorkbook = createWorkbook;
module.exports.buildCategoryWiseVarianceSummary = cachedBuildCategoryWiseVarianceSummary;
module.exports.buildStockSummaryReport = cachedBuildStockSummaryReport;
module.exports.buildPartwiseInventoryAuditReport = cachedBuildPartwiseInventoryAuditReport;
module.exports.attachReportModifications = attachReportModifications;
module.exports.resolveReportAuditQuery = resolveReportAuditQuery;
module.exports.buildPartsInventoryRefreshRows = cachedBuildPartsInventoryRefreshRows;
module.exports.addStockSummarySheet = addStockSummarySheet;
module.exports.validateValuationReports = validateValuationReports;
module.exports.getDakshReportLogoId = getDakshReportLogoId;
