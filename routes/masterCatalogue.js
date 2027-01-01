const fs = require('fs');
const express = require('express');
const multer = require('multer');
const ExcelJS = require('exceljs');
const { randomUUID } = require('crypto');
const MasterCatalogue = require('../models/MasterCatalogue');
const PartPriceHistory = require('../models/PartPriceHistory');
const Inventory = require('../models/Inventory');
const auth = require('./auth');
const { cleanText, normalizePartNumber } = require('../utils/normalize');
const { cataloguePayload } = require('../utils/catalogue');
const { downloadCompletePartMaster } = require('../utils/partMasterExport');
const uploadHistory = require('../services/MasterUploadHistoryService');
const { refreshActiveAuditPricesForParts, refreshOngoingAuditPrices } = require('../utils/ongoingAuditPricing');
const { applyCacheHeaders, getCachedResponse, invalidateCache } = require('../utils/safeCache');
const {
  MAX_UPLOAD_BYTES,
  appendUploadLog,
  catalogueFieldReference,
  createCatalogueTemplateWorkbook,
  failureFilePath,
  importCatalogue,
  purgeFailureFiles
} = require('../utils/catalogueUpload');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
  fileFilter(req, file, callback) {
    const name = cleanText(file && file.originalname).toLowerCase();
    if (/\.(xlsx|xls|csv)$/.test(name)) return callback(null, true);
    const error = new Error('Only .xlsx, .xls, and .csv catalogue files are supported');
    error.statusCode = 400;
    return callback(error);
  }
});

function uploadCatalogueFile(req, res, next) {
  upload.single('file')(req, res, (error) => {
    if (!error) return next();
    const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : Number(error.statusCode || 400);
    return res.status(status).json({ success: false, message: error.message });
  });
}

function nonVerificationScanClause() {
  return { $nor: [{ scanType: 'VERIFICATION' }, { type: 'VERIFICATION' }] };
}

function prepareLongUpload(req, res) {
  if (typeof req.setTimeout === 'function') req.setTimeout(0);
  if (typeof res.setTimeout === 'function') res.setTimeout(0);
}

function emitCatalogueUploadProgress(io, uploadId, progress = {}) {
  const id = cleanText(uploadId);
  if (!io || !id) return;
  io.emit('catalogue:upload:progress', { uploadId: id, ...progress });
}

async function sendCachedJson(res, namespace, query, builder, options = {}) {
  const result = await getCachedResponse(namespace, query, builder, options);
  applyCacheHeaders(res, result);
  return res.json(result.data);
}

function invalidateCatalogueCaches(scope = {}) {
  invalidateCache({
    tags: ['catalogue', 'master', 'search', 'report', 'reports', 'dashboard', 'dealer', 'bin', 'audit', 'inventory', 'scans', 'reconciliation', 'stock'],
    scope
  });
}

function priceChangedRows(result = {}) {
  if (result.importMode === 'moq-only') return [];
  return (Array.isArray(result.uploadRowResults) ? result.uploadRowResults : [])
    .filter((row) => ['INSERTED', 'UPDATED'].includes(row.status))
    .filter((row) => {
      const uploaded = row.uploadedValues || {};
      const existing = row.existingValues || {};
      const newMrp = Number(uploaded.mrp);
      const newDlc = Number(uploaded.dlc);
      if (existing.mrp === null || existing.mrp === undefined) return Number.isFinite(newMrp) || Number.isFinite(newDlc);
      return (Number.isFinite(newMrp) && newMrp !== Number(existing.mrp))
        || (Number.isFinite(newDlc) && newDlc !== Number(existing.dlc));
    })
    .map((row) => row.partNumber)
    .filter(Boolean);
}

async function refreshCurrentPricesForUpload(result, req, emitProgress) {
  const partNumbers = [...new Set(priceChangedRows(result))];
  if (!partNumbers.length) return null;
  emitProgress?.({ stage: 'recalculating-active-audits', percent: 96, message: `Refreshing prices for ${partNumbers.length.toLocaleString('en-IN')} changed parts...` });
  let refreshed;
  try {
    refreshed = await refreshActiveAuditPricesForParts(partNumbers, req.user);
  } catch (error) {
    result.priceSyncWarning = `Part Master prices were saved, but active audit refresh could not complete: ${String(error.message || error).slice(0, 240)}`;
    result.activeAuditPriceRefresh = { activeAuditCount: 0, updatedScanCount: 0, updatedStockCount: 0, failures: 1 };
    return result.activeAuditPriceRefresh;
  }
  if (refreshed.failures.length) {
    result.priceSyncWarning = `${refreshed.failures.length} active audit(s) could not be refreshed automatically.`;
  }
  result.activeAuditPriceRefresh = {
    activeAuditCount: refreshed.activeAuditCount,
    updatedScanCount: refreshed.updatedScanCount,
    updatedStockCount: refreshed.updatedStockCount,
    failures: refreshed.failures.length
  };
  const event = { reason: 'part-master-price-update', uploadId: req.body?.uploadId, ...result.activeAuditPriceRefresh };
  ['inventory:update', 'reports:update', 'dealer-stock:update', 'audit:prices-refreshed'].forEach((name) => req.io?.emit(name, event));
  return refreshed;
}

async function uploadErrorResponse(res, error, sourceFileName = '', extra = {}) {
  console.error('Master catalogue upload failed:', error);
  await appendUploadLog({
    event: 'catalogue-upload-error',
    sourceFileName,
    message: error.message,
    code: error.code || '',
    missingColumns: error.missingColumns || [],
    duplicateColumns: error.duplicateColumns || []
  });
  return res.status(Number(error.statusCode || 500)).json({
    success: false,
    message: error.message,
    missingColumns: error.missingColumns || undefined,
    duplicateColumns: error.duplicateColumns || undefined,
    ...extra
  });
}

router.post('/upload', auth.requireAuth, auth.requireAdmin, uploadCatalogueFile, async (req, res) => {
  prepareLongUpload(req, res);
  const requestedMode = String(req.body && (req.body.mode || req.body.importMode || req.body.catalogueUploadMode) || '').trim().toLowerCase();
  if (['moq-only', 'moq', 'minimum-order-quantity', 'update-moq'].includes(requestedMode)) {
    return res.status(403).json({ success: false, message: 'MOQ is locked and cannot be changed from the application.' });
  }
  const uploadId = cleanText(req.body && req.body.uploadId) || randomUUID();
  const emitProgress = (progress = {}) => emitCatalogueUploadProgress(req.io, uploadId, progress);
  try {
    emitProgress({
      stage: 'received',
      percent: 0,
      message: 'File received. Preparing upload...'
    });
    const result = await importCatalogue(req.file, {
      onProgress: emitProgress,
      mode: req.body && (req.body.mode || req.body.importMode || req.body.catalogueUploadMode)
    });
    await refreshCurrentPricesForUpload(result, req, emitProgress);
    try {
      await uploadHistory.recordMasterUpload({
        uploadId,
        fileName: req.file.originalname,
        mode: result.importMode || req.body?.mode || 'add-missing',
        user: req.user,
        summary: result,
        rows: result.uploadRowResults || []
      });
    } catch (historyError) {
      console.error('Master catalogue upload history could not be saved:', historyError);
      result.uploadHistoryWarning = 'Upload completed, but its detailed history could not be saved.';
    }
    delete result.uploadRowResults;
    emitProgress({
      stage: result.priceSyncWarning ? 'price-sync-warning' : 'completed',
      percent: result.priceSyncWarning ? 99 : 100,
      message: result.priceSyncWarning ? 'Upload saved; active audit price refresh needs attention.' : 'Upload completed',
      ...result
    });
    invalidateCatalogueCaches();
    req.io?.emit('master:update');
    return res.json({ success: true, uploadId, ...result });
  } catch (error) {
    try {
      await uploadHistory.recordMasterUpload({
        uploadId, fileName: req.file?.originalname, mode: req.body?.mode, user: req.user,
        summary: { uploadFailed: true, failedRowsCount: 1 },
        rows: [{ excelRowNumber: 1, partNumber: '', status: 'FAILED', reason: error.message || 'Upload failed' }]
      });
    } catch (historyError) { console.error('Failed upload history could not be saved:', historyError); }
    emitProgress({
      stage: 'error',
      percent: 100,
      message: error.message || 'Upload failed'
    });
    return uploadErrorResponse(res, error, req.file && req.file.originalname);
  }
});

router.post('/refresh-audit-prices', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const result = await refreshOngoingAuditPrices(req.body, req.user);
    invalidateCache({
      tags: ['inventory', 'reconciliation', 'stock', 'report', 'dashboard', 'audit', 'bin'],
      scope: { dealerCode: result.dealerCode, auditId: result.auditId }
    });
    const event = { reason: 'audit-price-refresh', ...result };
    ['inventory:update', 'reports:update', 'dealer-stock:update', 'audit:prices-refreshed']
      .forEach((name) => req.io?.emit(name, event));
    return res.json({
      success: true, ...result,
      message: `Audit prices refreshed: ${result.updatedScanCount} scans and ${result.updatedStockCount} stock rows updated.${result.missingPartCount ? ` ${result.missingPartCount} parts were not found in Master; their saved prices were retained.` : ''}`
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
});

router.get('/required-columns', auth.requireAuth, (_req, res) => {
  return res.json({
    success: true,
    columns: catalogueFieldReference(),
    message: 'Download the template first, then keep the first row as headers. MRP/DLC update files need Part Number, MRP and DLP only.'
  });
});

router.get('/template', auth.requireAuth, auth.requireAdmin, async (_req, res) => {
  try {
    const workbook = await createCatalogueTemplateWorkbook();
    const buffer = await workbook.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="Part_Master_Catalogue_Template.xlsx"');
    return res.send(Buffer.from(buffer));
  } catch (error) {
    console.error('Catalogue template generation failed:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/upload-history', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    return res.json({ success: true, ...(await uploadHistory.listMasterUploads(req.query)) });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/upload-history/:uploadId/rows', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const batch = await uploadHistory.getMasterUpload(req.params.uploadId);
    if (!batch) return res.status(404).json({ success: false, message: 'Upload history was not found.' });
    return res.json({ success: true, batch, ...(await uploadHistory.listMasterUploadRows(req.params.uploadId, req.query)) });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/upload-history/:uploadId/download', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const batch = await uploadHistory.getMasterUpload(req.params.uploadId);
    if (!batch) return res.status(404).json({ success: false, message: 'Upload history was not found.' });
    const status = cleanText(req.query.status).toUpperCase();
    const template = req.query.template === '1' && status === 'SKIPPED';
    const workbook = new ExcelJS.Workbook();
    const reportColumns = [
      { header: 'Upload ID', key: 'uploadId', width: 38 }, { header: 'Source File', key: 'sourceFileName', width: 32 },
      { header: 'Uploaded By', key: 'uploadedBy', width: 22 }, { header: 'Uploaded At', key: 'uploadedAt', width: 24 },
      { header: 'Excel Row', key: 'excelRowNumber', width: 12 }, { header: 'Part Number', key: 'partNumber', width: 22 },
      { header: 'Description', key: 'description', width: 38 }, { header: 'Category', key: 'productCategory', width: 22 },
      { header: 'Product Group', key: 'productGroup', width: 20 }, { header: 'Subgroup', key: 'partSubGroup', width: 20 },
      { header: 'Model', key: 'model', width: 18 }, { header: 'Year', key: 'manufacturingYear', width: 12 },
      { header: 'Uploaded MRP', key: 'uploadedMrp', width: 15 }, { header: 'Existing MRP', key: 'existingMrp', width: 15 },
      { header: 'Uploaded DLC', key: 'uploadedDlc', width: 15 }, { header: 'Existing DLC', key: 'existingDlc', width: 15 },
      { header: 'Uploaded MOQ', key: 'uploadedMoq', width: 15 }, { header: 'Existing MOQ', key: 'existingMoq', width: 15 },
      { header: 'Status', key: 'status', width: 16 }, { header: 'Reason', key: 'reason', width: 42 }
    ];
    const templateColumns = [
      { header: 'Part Number', key: 'partNumber', width: 22 }, { header: 'Part Description', key: 'description', width: 38 },
      { header: 'Product Category', key: 'productCategory', width: 22 }, { header: 'Product Group', key: 'productGroup', width: 20 },
      { header: 'Part Subgroup', key: 'partSubGroup', width: 20 }, { header: 'Model', key: 'model', width: 18 },
      { header: 'Manufacturing Year', key: 'manufacturingYear', width: 18 }, { header: 'MRP', key: 'mrp', width: 15 },
      { header: 'DLC', key: 'dlc', width: 15 }, { header: 'MOQ', key: 'moq', width: 12 }
    ];
    const columns = template ? templateColumns : reportColumns;
    const sheet = workbook.addWorksheet((template ? 'Skipped Upload Template' : (status ? `${status} Parts` : 'Complete Upload Report')).slice(0, 31));
    sheet.columns = columns;
    const exportRows = [];
    const rowQuery = { status, search: cleanText(req.query.search), limit: 200, page: 1 };
    const firstPage = await uploadHistory.listMasterUploadRows(req.params.uploadId, rowQuery);
    for (let page = 1; page <= firstPage.totalPages; page += 1) {
      const result = page === 1 ? firstPage : await uploadHistory.listMasterUploadRows(req.params.uploadId, { ...rowQuery, page });
      exportRows.push(...result.rows.map((row) => template ? ({
        partNumber: row.partNumber, description: row.description, productCategory: row.uploadedValues?.productCategory || row.productCategory,
        productGroup: row.uploadedValues?.productGroup || row.productGroup, partSubGroup: row.uploadedValues?.partSubGroup || row.partSubGroup,
        model: row.uploadedValues?.model || row.model, manufacturingYear: row.uploadedValues?.manufacturingYear || row.manufacturingYear,
        mrp: row.uploadedValues?.mrp ?? '', dlc: row.uploadedValues?.dlc ?? '', moq: row.uploadedValues?.moq ?? ''
      }) : ({
        ...row,
        uploadId: batch.uploadId, sourceFileName: batch.fileName, uploadedBy: batch.uploadedBy, uploadedAt: batch.createdAt,
        uploadedMrp: row.uploadedValues?.mrp ?? '', existingMrp: row.existingValues?.mrp ?? '',
        uploadedDlc: row.uploadedValues?.dlc ?? '', existingDlc: row.existingValues?.dlc ?? '',
        uploadedMoq: row.uploadedValues?.moq ?? '', existingMoq: row.existingValues?.moq ?? ''
      })));
    }
    if (String(req.query.format || '').toLowerCase() === 'csv') {
      const csvEscape = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
      const csv = [columns.map((column) => csvEscape(column.header)).join(','),
        ...exportRows.map((row) => columns.map((column) => csvEscape(row[column.key])).join(','))].join('\r\n');
      const suffix = template ? 'skipped_template' : (status ? status.toLowerCase() : 'complete');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="Part_Master_Upload_${req.params.uploadId}_${suffix}.csv"`);
      return res.send(`\uFEFF${csv}`);
    }
    sheet.addRows(exportRows);
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    sheet.autoFilter = { from: 'A1', to: `${String.fromCharCode(64 + columns.length)}${Math.max(1, firstPage.total + 1)}` };
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153A5B' } };
    const buffer = await workbook.xlsx.writeBuffer();
    const suffix = template ? 'skipped_template' : (status ? status.toLowerCase() : 'complete');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Part_Master_Upload_${req.params.uploadId}_${suffix}.xlsx"`);
    return res.send(Buffer.from(buffer));
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/price-history', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    return res.json({ success: true, ...(await uploadHistory.listMasterPriceChanges(req.query)) });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/price-history/download', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const filters = { search: req.query.search, from: req.query.from, to: req.query.to };
    const first = await uploadHistory.listMasterPriceChanges({ ...filters, limit: 200, page: 1 });
    const rows = [...first.rows];
    for (let page = 2; page <= first.totalPages; page += 1) {
      rows.push(...(await uploadHistory.listMasterPriceChanges({ ...filters, limit: 200, page })).rows);
    }
    const columns = [
      ['Part Number', 'partNumber'], ['Old MRP', 'oldMrp'], ['New MRP', 'newMrp'],
      ['Old DLC', 'oldDlc'], ['New DLC', 'newDlc'], ['Changed By', 'changedBy'],
      ['Changed At', 'changedAt'], ['Upload ID', 'uploadId'], ['Source File', 'sourceFileName']
    ];
    if (String(req.query.format || '').toLowerCase() === 'csv') {
      const csvEscape = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
      const body = [columns.map(([header]) => csvEscape(header)).join(','),
        ...rows.map((row) => columns.map(([, key]) => csvEscape(row[key])).join(','))].join('\r\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="Part_Master_Price_Change_History.csv"');
      return res.send(`\uFEFF${body}`);
    }
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Price Change History');
    sheet.columns = columns.map(([header, key]) => ({ header, key, width: header.length < 14 ? 18 : 26 }));
    sheet.addRows(rows);
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    sheet.autoFilter = { from: 'A1', to: `I${Math.max(1, rows.length + 1)}` };
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153A5B' } };
    const buffer = await workbook.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="Part_Master_Price_Change_History.xlsx"');
    return res.send(Buffer.from(buffer));
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/export', auth.requireAuth, auth.requireAdmin, downloadCompletePartMaster);

router.get('/upload-failures/:downloadId', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  const file = failureFilePath(req.params.downloadId);
  if (!file || !fs.existsSync(file)) {
    return res.status(404).json({ success: false, message: 'Failed-row workbook has expired or does not exist' });
  }
  return res.download(file, 'Master_Catalogue_Failed_Rows.xlsx');
});

router.delete('/part/:partNumber', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const normalizedPartNumber = normalizePartNumber(req.params.partNumber);
    if (!normalizedPartNumber) return res.status(400).json({ success: false, message: 'A valid part number is required.' });
    const result = await MasterCatalogue.updateMany({
      $or: [{ normalizedPartNumber }, { partNumber: normalizedPartNumber }, { partNo: normalizedPartNumber }]
    }, { $set: { activeStatus: false } });
    if (!result.matchedCount) return res.status(404).json({ success: false, message: 'Part was not found.' });
    req.io?.emit('master:update');
    invalidateCatalogueCaches();
    return res.json({ success: true, archivedCount: result.modifiedCount || 0, message: 'Part removed from the active Part Master list.' });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.delete('/', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const [result, priceResult] = await Promise.all([
      MasterCatalogue.deleteMany({}),
      PartPriceHistory.updateMany({ isCurrentPrice: true }, {
        $set: { effectiveTo: new Date(Date.now() - 1), isCurrentPrice: false }
      })
    ]);
    await purgeFailureFiles();
    req.io?.emit('master:update');
    invalidateCatalogueCaches();
    return res.json({
      success: true,
      deletedOldRowsCount: result.deletedCount || 0,
      deletedPriceHistoryRowsCount: 0,
      closedPriceHistoryRowsCount: priceResult.modifiedCount || 0,
      currentMasterRecordCount: 0,
      masterCatalogueCount: 0
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/delete-and-reupload', auth.requireAuth, auth.requireAdmin, uploadCatalogueFile, async (req, res) => {
  prepareLongUpload(req, res);
  const uploadId = cleanText(req.body && req.body.uploadId) || randomUUID();
  const emitProgress = (progress = {}) => emitCatalogueUploadProgress(req.io, uploadId, progress);
  let deletedOldRowsCount = 0;
  let deletedPriceHistoryRowsCount = 0;
  let closedPriceHistoryRowsCount = 0;
  try {
    emitProgress({
      stage: 'deleting-old-catalogue',
      percent: 0,
      message: 'Deleting old catalogue...'
    });
    const [deletedRows, closedPriceRows] = await Promise.all([
      MasterCatalogue.deleteMany({}),
      PartPriceHistory.updateMany({ isCurrentPrice: true }, {
        $set: { effectiveTo: new Date(Date.now() - 1), isCurrentPrice: false }
      })
    ]);
    deletedOldRowsCount = deletedRows.deletedCount || 0;
    deletedPriceHistoryRowsCount = 0;
    closedPriceHistoryRowsCount = closedPriceRows.modifiedCount || 0;
    await purgeFailureFiles();
    emitProgress({
      stage: 'deleted-old-catalogue',
      percent: 35,
      deletedOldRowsCount,
      deletedPriceHistoryRowsCount,
      closedPriceHistoryRowsCount,
      message: `Old catalogue deleted: ${deletedOldRowsCount} rows`
    });
    const result = await importCatalogue(req.file, { onProgress: emitProgress, mode: 'replace' });
    await refreshCurrentPricesForUpload(result, req, emitProgress);
    try {
      await uploadHistory.recordMasterUpload({ uploadId, fileName: req.file.originalname, mode: 'replace', user: req.user, summary: result, rows: result.uploadRowResults || [] });
    } catch (historyError) {
      console.error('Master catalogue upload history could not be saved:', historyError);
      result.uploadHistoryWarning = 'Upload completed, but its detailed history could not be saved.';
    }
    delete result.uploadRowResults;
    emitProgress({
      stage: result.priceSyncWarning ? 'price-sync-warning' : 'completed',
      percent: result.priceSyncWarning ? 99 : 100,
      deletedOldRowsCount,
      closedPriceHistoryRowsCount,
      deletedPriceHistoryRowsCount,
      message: result.priceSyncWarning ? 'Catalogue replaced; active audit price refresh needs attention.' : 'Delete and reupload completed',
      ...result
    });
    req.io?.emit('master:update');
    invalidateCatalogueCaches();
    return res.json({
      success: true,
      uploadId,
      deletedOldRowsCount,
      deletedPriceHistoryRowsCount,
      ...result
    });
  } catch (error) {
    emitProgress({
      stage: 'error',
      percent: 100,
      message: error.message || 'Delete and reupload failed'
    });
    try {
      await uploadHistory.recordMasterUpload({
        uploadId, fileName: req.file?.originalname, mode: 'replace', user: req.user,
        summary: { uploadFailed: true, failedRowsCount: 1, deletedOldRowsCount, deletedPriceHistoryRowsCount },
        rows: [{ excelRowNumber: 1, partNumber: '', status: 'FAILED', reason: error.message || 'Delete and reupload failed' }]
      });
    } catch (historyError) { console.error('Failed replacement upload history could not be saved:', historyError); }
    return uploadErrorResponse(res, error, req.file && req.file.originalname, {
      deletedOldRowsCount,
      deletedPriceHistoryRowsCount
    });
  }
});

router.get('/search', auth.requireAuth, async (req, res) => {
  try {
    return await sendCachedJson(res, 'search', req.query, async (normalizedQuery) => {
      const q = cleanText(normalizedQuery.q);
      const page = Math.max(Number(normalizedQuery.page || 1), 1);
      const limit = Math.min(Math.max(Number(normalizedQuery.limit || 50), 1), 50);
      const skip = (page - 1) * limit;
      const normalized = normalizePartNumber(q);
      const safeText = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const safePart = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const filter = q ? {
        $or: [
          { partNumber: { $regex: safePart, $options: 'i' } },
          { normalizedPartNumber: { $regex: safePart, $options: 'i' } },
          { partDescription: { $regex: safeText, $options: 'i' } },
          { productCategory: { $regex: safeText, $options: 'i' } },
          { model: { $regex: safeText, $options: 'i' } },
          { year: { $regex: safeText, $options: 'i' } },
          { manufacturingYear: { $regex: safeText, $options: 'i' } },
          { productGroup: { $regex: safeText, $options: 'i' } },
          { partSubGroup: { $regex: safeText, $options: 'i' } },
          { dlc: Number.isFinite(Number(q)) ? Number(q) : -1 }
        ]
      } : { _id: null };
      const [total, records] = await Promise.all([
        MasterCatalogue.countDocuments(filter),
        MasterCatalogue.find(filter).sort({ partNumber: 1 }).skip(skip).limit(limit).lean()
      ]);
      return { success: true, records, parts: records.map(cataloguePayload), page, limit, total, totalPages: Math.ceil(total / limit) };
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/unmatched-parts', auth.requireAuth, async (req, res) => {
  try {
    return await sendCachedJson(res, 'search', req.query, async () => {
      const rows = await Inventory.aggregate([
        { $match: { ...nonVerificationScanClause(), $or: [{ masterMatch: false }, { isMasterMatched: false }, { warnings: /Invalid part number - not found in master catalogue|Part not found in Master Catalogue|Not Found in Master/i }] } },
        { $group: { _id: '$normalizedPartNumber', partNumber: { $first: '$partNumber' }, scanCount: { $sum: 1 }, lastScanTime: { $max: '$timestamp' } } },
        { $sort: { lastScanTime: -1 } }
      ]);
      return { success: true, rows: rows.map((row) => ({ partNumber: row.partNumber || row._id, scanCount: row.scanCount, lastScanTime: row.lastScanTime })) };
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
