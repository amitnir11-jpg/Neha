const Inventory = require('../models/Inventory');
const { normalizePartNumber } = require('../utils/normalize');
const { uniqueReportScans } = require('../utils/reportScanIdentity');
const { stockMovementQuantity, activeStockTransaction } = require('../utils/stockQuantity');
const { upiCodeValue } = require('../utils/inventoryMovementState');

function calculateSkuBins(rows = []) {
  const bins = new Map();
  for (const row of uniqueReportScans(rows)) {
    // SKU movements never silently consume an individually tracked UPI.
    if (!activeStockTransaction(row) || upiCodeValue(row)) continue;
    const binLocation = String(row.binLocation || row.bin || row.sourceBin || '').trim().toUpperCase();
    if (!binLocation) continue;
    bins.set(binLocation, (bins.get(binLocation) || 0) + stockMovementQuantity(row));
  }
  return Array.from(bins, ([binLocation, availableQty]) => ({ binLocation, availableQty }))
    .filter(bin => bin.availableQty > 0)
    .sort((a, b) => a.binLocation.localeCompare(b.binLocation, undefined, { numeric: true }));
}

function calculatePhysicalBins(rows = []) {
  const bins = new Map();
  for (const row of uniqueReportScans(rows)) {
    if (!activeStockTransaction(row)) continue;
    const binLocation = String(row.stockDeductedFromBin || row.sourceBin || row.binLocation || row.bin || '').trim().toUpperCase();
    if (!binLocation) continue;
    bins.set(binLocation, (bins.get(binLocation) || 0) + stockMovementQuantity(row));
  }
  return Array.from(bins, ([binLocation, availableQty]) => ({ binLocation, availableQty }))
    .filter(bin => bin.availableQty > 0)
    .sort((a, b) => a.binLocation.localeCompare(b.binLocation, undefined, { numeric: true }));
}

function stockEligibility(rows = []) {
  const binOptions = calculateSkuBins(rows);
  const physicalBins = calculatePhysicalBins(rows);
  const manualByBin = new Map(binOptions.map((bin) => [bin.binLocation, Number(bin.availableQty || 0)]));
  const upiTrackedBins = physicalBins.map((bin) => ({
    binLocation: bin.binLocation,
    availableQty: Math.max(0, Number(bin.availableQty || 0) - (manualByBin.get(bin.binLocation) || 0))
  })).filter((bin) => bin.availableQty > 0);
  const manualAvailableQty = binOptions.reduce((total, bin) => total + Number(bin.availableQty || 0), 0);
  const physicalAvailableQty = physicalBins.reduce((total, bin) => total + Number(bin.availableQty || 0), 0);
  // Every quantity that remains physical but cannot be moved by a part-only
  // SKU request is individually UPI-tracked. Keep this diagnostic separate
  // from manual availability so neither UI nor API can mistake one for other.
  const upiTrackedAvailableQty = Math.max(0, physicalAvailableQty - manualAvailableQty);
  return { binOptions, physicalBins, upiTrackedBins, manualAvailableQty, physicalAvailableQty, upiTrackedAvailableQty,
    requiresUpi: upiTrackedAvailableQty > 0 && manualAvailableQty === 0 };
}

async function loadSkuStockEligibility({ dealerCode, auditId, partNumber }) {
  const part = normalizePartNumber(partNumber);
  if (!dealerCode || !auditId || !part) {
    return { binOptions: [], physicalBins: [], upiTrackedBins: [], manualAvailableQty: 0, physicalAvailableQty: 0, upiTrackedAvailableQty: 0, requiresUpi: false };
  }
  const filter = require('../routes/inventory').applyTransactionScanFilter({ dealerCode, auditId,
    $or: [{ normalizedPartNumber: part }, { partNumber: part }, { part }] });
  return stockEligibility(await Inventory.find(filter).lean());
}

async function loadSkuBins({ dealerCode, auditId, partNumber }) {
  return (await loadSkuStockEligibility({ dealerCode, auditId, partNumber })).binOptions;
}

async function prepareSkuSourceLocation(scan) {
  const eligibility = await loadSkuStockEligibility(scan);
  // Manual OUTWARD is explicitly allowed to deduct by a selected physical bin.
  // QR/UPI movements still use their exact identity location in sync.js.
  const bins = scan.allowTrackedBinManualOutward === true ? eligibility.physicalBins : eligibility.binOptions;
  const requestedBin = String(scan.binLocation || '').trim().toUpperCase();
  // A part-only request (manual entry or an ordinary barcode) cannot prove
  // which physical bin holds the unit. Always require an explicit choice,
  // even when there is presently only one eligible bin. Only a unique UPI may
  // auto-detect a source location.
  // A fitted QR/SKU transaction consumes physical stock just like OUTWARD.
  // When no bin was supplied by the APK, take the first eligible live bin
  // (the list is centrally sorted) and persist it as the exact source. This
  // keeps the fitted ledger, Bin Transfer and dashboard in agreement.
  const requiredQty = Number(scan.quantity || 1);
  const autoSelectFittedBin = scan.scanType === 'FITTED' && !requestedBin && bins.some(bin => Number(bin.availableQty || 0) >= requiredQty);
  const selected = requestedBin
    ? bins.find(bin => bin.binLocation === requestedBin)
    : (autoSelectFittedBin ? bins.find(bin => Number(bin.availableQty || 0) >= requiredQty) : null);
  if (!selected) return {
    status: bins.length > 0 && !requestedBin ? 'bin_selection_required' : 'failed',
    httpStatus: bins.length > 0 && !requestedBin ? 409 : 422,
    requiresBinSelection: bins.length > 0 && !requestedBin,
    binOptions: bins,
    stockEligibility: eligibility,
    error: bins.length > 0 && !requestedBin ? 'Select the source bin for this part-only movement.'
      : eligibility.requiresUpi ? 'Available stock is individually UPI-tracked. Scan an eligible unique UPI to move it.'
        : eligibility.physicalAvailableQty > 0 ? 'The requested quantity is not available as non-UPI stock in the selected source bin.'
          : 'No eligible physical stock is available for this part.'
  };
  if (selected.availableQty < requiredQty) return { status: 'failed', httpStatus: 422, binOptions: bins, stockEligibility: eligibility,
    error: `Only ${selected.availableQty} non-UPI unit(s) are available in source bin ${selected.binLocation}.` };
  scan.binLocation = selected.binLocation;
  scan.bin = selected.binLocation;
  scan.sourceBin = selected.binLocation;
  scan.stockDeductedFromBin = selected.binLocation;
  scan.autoDetectedBin = autoSelectFittedBin;
  scan.binSelectionMode = autoSelectFittedBin ? 'AUTO_FITTED_STOCK' : 'SKU_SELECTED';
  return null;
}

module.exports = { calculateSkuBins, calculatePhysicalBins, stockEligibility, loadSkuBins, loadSkuStockEligibility, prepareSkuSourceLocation };
