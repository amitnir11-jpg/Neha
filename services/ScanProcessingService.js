function clean(value) {
  return String(value || '').trim();
}

function publicScan(scan = {}) {
  try {
    const inventory = require('../routes/inventory');
    return inventory.publicScan ? inventory.publicScan(scan) : scan;
  } catch (error) {
    return scan;
  }
}

function requestLike(req = {}, input = {}) {
  const app = req.app || { get: () => null };
  return {
    ...req,
    app,
    io: req.io || (app && typeof app.get === 'function' ? app.get('io') : null),
    body: {
      ...(req.body && typeof req.body === 'object' ? req.body : {}),
      ...(input && typeof input === 'object' ? input : {})
    },
    query: req.query || {},
    user: req.user || null,
    headers: req.headers || {},
    originalUrl: req.originalUrl || req.url || '',
    get: typeof req.get === 'function' ? req.get.bind(req) : () => '',
    protocol: req.protocol || 'https',
    ip: req.ip || '',
    socket: req.socket || {}
  };
}

function responseStatusFor(result = {}) {
  if (result.httpStatus) return result.httpStatus;
  const status = clean(result.status).toLowerCase();
  if (status === 'synced') return result.updated ? 200 : 201;
  if (status === 'verification') return 200;
  if (status === 'duplicate') return 409;
  return 422;
}

function scanProcessLog(level, stage, details = {}) {
  if (process.env.SCAN_DEBUG_LOGS !== 'true') return;
  const logger = level === 'error' ? console.error : level === 'warn' ? console.warn : console.info;
  logger(`[SCAN_PROCESS] ${stage}`, details);
}

async function processScan(input = {}, options = {}) {
  const perfEnabled = process.env.SCAN_PERF_LOGS === 'true';
  const perfStart = performance.now();
  const sync = require('../routes/sync');
  const req = requestLike(options.req || {}, input);
  req.scanRequestId = String(req.scanRequestId || input.scanRequestId || '');
  const normalized = sync.normalizeScan(input);
  if (process.env.NODE_ENV === 'test' && process.env.SCAN_QUANTITY_DIAGNOSTICS === 'true') {
    console.info('[SCAN_QUANTITY_INPUT]', JSON.stringify({
      scanId: normalized.uniqueScanId,
      rawQuantity: require('./BarcodeDecoderService').decodeBarcode(normalized.rawScanString).rawQuantity,
      parsedQuantity: normalized.parsed?.qty,
      frontendQuantity: input.quantity ?? input.qty,
      normalizedQuantity: normalized.quantity
    }));
  }
  const normalizedAt = performance.now();
  scanProcessLog('info', 'incoming', {
    route: clean(req.originalUrl || req.url || '/api/scans/process'),
    source: clean(normalized.scanSource || input.scanSource || input.source || 'unknown'),
    scanType: clean(normalized.scanType || normalized.type || ''),
    partNumber: clean(normalized.partNumber || normalized.part || ''),
    dealerCode: clean(normalized.dealerCode || ''),
    auditId: clean(normalized.auditId || ''),
    upiId: clean(normalized.upiId || normalized.upiNo || ''),
    syncKey: clean(normalized.syncKey || ''),
    scanId: clean(normalized.scanId || normalized.uniqueScanId || '')
  });
  const { runWithDatabasePerfContext } = require('./prisma');
  const result = await runWithDatabasePerfContext(req.scanRequestId, () => sync.saveNormalizedScan(normalized, req, {
    scanHistoryOutward: options.scanHistoryOutward === true
  }));
  const savedAt = performance.now();
  const status = clean(result.status).toLowerCase();
  const success = status === 'synced' || status === 'verification';
  const scan = publicScan(result.scan || result.updated || normalized);
  if (process.env.NODE_ENV === 'test' && process.env.SCAN_QUANTITY_DIAGNOSTICS === 'true') {
    console.info('[SCAN_QUANTITY_RESULT]', JSON.stringify({
      scanId: normalized.uniqueScanId, status,
      acceptedQuantity: normalized.quantity,
      storedQuantity: status === 'synced' ? result.scan?.qty : null,
      responseQuantity: scan.qty ?? scan.quantity
    }));
  }
  const message = result.message || result.error || (success ? 'Scan saved successfully' : 'Scan could not be saved');
  const duplicate = status === 'duplicate' || Boolean(result.duplicate);
  const updated = Boolean(result.updated);
  const logStatus = status === 'synced' ? 'inserted' : status || 'failed';
  const log = {
    status: logStatus,
    scanId: scan.scanId || scan.uniqueScanId || normalized.scanId || '',
    uniqueScanId: scan.uniqueScanId || scan.scanId || normalized.uniqueScanId || '',
    clientScanId: normalized.clientScanId || input.clientScanId || input.localId || '',
    clientSyncKey: normalized.clientSyncKey || input.clientSyncKey || input.syncKey || '',
    localId: input.localId || normalized.clientScanId || '',
    syncKey: scan.syncKey || normalized.syncKey || '',
    partNumber: scan.partNumber || scan.part || normalized.partNumber || '',
    upiId: scan.upiId || scan.upiNo || normalized.upiId || '',
    dealer: scan.dealerCode || normalized.dealerCode || '',
    errorMessage: success ? '' : message
  };

  scanProcessLog(success ? 'info' : duplicate ? 'warn' : 'error', 'result', {
    route: clean(req.originalUrl || req.url || '/api/scans/process'),
    source: clean(normalized.scanSource || input.scanSource || input.source || 'unknown'),
    status,
    duplicate,
    masterFound: scan.masterFound !== undefined ? Boolean(scan.masterFound) : undefined,
    masterMatch: scan.isMasterMatched !== undefined
      ? Boolean(scan.isMasterMatched)
      : (scan.masterMatch !== undefined ? Boolean(scan.masterMatch) : undefined),
    partNumber: clean(scan.partNumber || scan.part || normalized.partNumber || ''),
    dealerCode: clean(scan.dealerCode || normalized.dealerCode || ''),
    auditId: clean(scan.auditId || normalized.auditId || ''),
    upiId: clean(scan.upiId || scan.upiNo || normalized.upiId || ''),
    scanId: clean(scan.scanId || scan.uniqueScanId || normalized.scanId || ''),
    syncKey: clean(scan.syncKey || normalized.syncKey || ''),
    message
  });

  if (perfEnabled) console.info('[SCAN_PERF_REQUEST]', JSON.stringify({
    totalMs: Math.round(performance.now() - perfStart),
    normalizeMs: Math.round(normalizedAt - perfStart),
    saveNormalizedScanMs: Math.round(savedAt - normalizedAt),
    responseFormattingMs: Math.round(performance.now() - savedAt),
    scanRequestId: req.scanRequestId,
    status,
    scanType: normalized.scanType,
    source: normalized.source
  }));

  // The scan screen refreshes the part summary after it receives the saved
  // scan.  Loading it here used to put an additional inventory aggregation on
  // every write request.  Keep it available for callers that explicitly need
  // an inline snapshot, but leave the normal save response on the write path.
  let partSummary;
  if (input.includePartSummary === true && success && status !== 'verification') {
    try {
      partSummary = await require('./StockCalculationService').loadPartStock({
        dealerCode: scan.dealerCode, auditId: scan.auditId, partNumber: scan.partNumber || scan.part
      });
    } catch (error) {
      scanProcessLog('warn', 'part-summary-unavailable', { message: error.message });
    }
  }
  let firstReceipt;
  if (status === 'synced' && !result.alreadyApplied && !updated && clean(normalized.scanType).toUpperCase() === 'INWARD') {
    try {
      firstReceipt = await require('./NewPartIdentificationService').firstRecordedReceipt(result.scan || scan);
    } catch (error) {
      scanProcessLog('warn', 'first-receipt-unavailable', { message: error.message });
    }
  }
  return {
    partSummary,
    firstReceipt,
    requiresBinSelection: Boolean(result.requiresBinSelection),
    binOptions: result.binOptions,
    success,
    status,
    httpStatus: responseStatusFor(result),
    message,
    scan,
    parsed: normalized.parsed || {},
    duplicate,
    skipped: duplicate || Boolean(result.skipped),
    upiDuplicate: Boolean(result.upiDuplicate) || (duplicate && /upi/i.test(message)),
    manualDuplicate: Boolean(result.manualDuplicate),
    fittedDuplicate: Boolean(result.fittedDuplicate),
    existing: result.existing ? publicScan(result.existing) : undefined,
    requestedQty: result.requestedQty,
    existingQty: result.existingQty,
    binLocation: result.binLocation || scan.binLocation || scan.bin || '',
    partNumber: result.partNumber || scan.partNumber || scan.part || normalized.partNumber || '',
    reason: result.reason || '',
    updated,
    alreadyApplied: Boolean(result.alreadyApplied),
    addedQuantity: result.addedQuantity,
    newQuantity: result.newQuantity,
    smartBinWarning: Boolean(result.smartBinWarning),
    smartBinSuggestion: result.smartBinSuggestion ? {
      ...result.smartBinSuggestion,
      partDescription: result.smartBinSuggestion.partDescription || scan.partDescription || scan.partName || ''
    } : undefined,
    smartBinDecision: result.smartBinDecision || scan.smartBinDecision || '',
    smartBinReason: result.smartBinReason || scan.smartBinReason || '',
    smartBinExistingBins: Array.isArray(result.smartBinExistingBins)
      ? result.smartBinExistingBins
      : (Array.isArray(result.existingBins) ? result.existingBins : []),
    smartBinCurrentBin: result.smartBinCurrentBin || scan.smartBinCurrentBin || scan.binLocation || scan.bin || '',
    smartBinSelectedBin: result.smartBinSelectedBin || scan.smartBinSelectedBin || scan.binLocation || scan.bin || '',
    smartBinLocationType: result.smartBinLocationType || scan.smartBinLocationType || '',
    smartBinIsSecondaryLocation: result.smartBinIsSecondaryLocation,
    partDescription: result.partDescription || scan.partDescription || scan.partName || '',
    logs: [log],
    insertedRecords: status === 'synced' && !updated ? [scan] : [],
    insertedCount: status === 'synced' && !updated ? 1 : 0,
    syncedCount: status === 'synced' ? 1 : 0,
    duplicateCount: duplicate ? 1 : 0,
    failedCount: success || duplicate ? 0 : 1,
    verification: status === 'verification'
  };
}

module.exports = {
  processScan
};
