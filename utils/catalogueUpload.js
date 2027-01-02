const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');
const MasterCatalogue = require('../models/MasterCatalogue');
const PartPriceHistory = require('../models/PartPriceHistory');
const { cleanText, normalizePartNumber } = require('./normalize');
const { applyProductGroup } = require('./productGroupClassifier');

function envNumber(name, fallback, minimum) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? Math.max(minimum, value) : fallback;
}

const MAX_UPLOAD_BYTES = envNumber('CATALOGUE_UPLOAD_MAX_MB', 100, 10) * 1024 * 1024;
const BULK_CHUNK_SIZE = envNumber('CATALOGUE_UPLOAD_CHUNK_SIZE', 500, 100);
const FAILURE_RETENTION_MS = envNumber('CATALOGUE_FAILURE_RETENTION_HOURS', 24, 1) * 60 * 60 * 1000;
const FAILURE_DIR = require('./writablePaths').writablePath('Logs', 'catalogue-upload-failures');
const UPLOAD_LOG = require('./writablePaths').writablePath('Logs', 'catalogue-upload.log');

const CATALOGUE_COLUMNS = [
  {
    header: 'Part Number',
    key: 'partNumber',
    aliases: ['Part No', 'Part No.', 'PartNumber', 'Part No #', 'Item Code', 'Material Code'],
    mandatory: true,
    description: 'Unique part number used for master lookup and scan matching.'
  },
  {
    header: 'Part Description',
    key: 'partDescription',
    aliases: ['Part Name', 'Description', 'Part Desc', 'Part Name / Description'],
    mandatory: true,
    description: 'Display description for the part.'
  },
  {
    header: 'Active Flag',
    key: 'activeFlag',
    aliases: ['Active', 'Status'],
    mandatory: false,
    description: 'Optional Y/N flag. Blank rows default to active.'
  },
  {
    header: 'Product Category',
    key: 'productCategory',
    aliases: ['Category', 'Part Category'],
    mandatory: false,
    description: 'Category or head used for reporting and grouping.'
  },
  {
    header: 'Product Group',
    key: 'productGroup',
    aliases: ['Group', 'Product Group Name'],
    mandatory: false,
    description: 'Primary product group.'
  },
  {
    header: 'Product Group SubGroup',
    key: 'partSubGroup',
    aliases: ['Part SubGroup', 'Part Sub Group', 'Product SubGroup', 'SubGroup'],
    mandatory: false,
    description: 'Product sub-group / child grouping.'
  },
  {
    header: 'Model',
    key: 'model',
    aliases: ['Vehicle Model'],
    mandatory: false,
    description: 'Model reference from the catalogue.'
  },
  {
    header: 'Manufacturing Year',
    key: 'manufacturingYear',
    aliases: ['Year', 'Gen', 'MFG Year', 'Manufacturing Year / Gen'],
    mandatory: false,
    description: 'Manufacturing year or generation.'
  },
  {
    header: 'Product Type',
    key: 'productType',
    aliases: ['Type'],
    mandatory: false,
    description: 'Product type such as Spare Part, Accessory, etc.'
  },
  {
    header: 'MRP',
    key: 'mrp',
    aliases: ['MRP Price', 'Price', 'Rate'],
    mandatory: true,
    description: 'Maximum retail price. Required for upload.'
  },
  {
    header: 'DLP',
    key: 'dlc',
    aliases: ['DLC', 'Landed Cost'],
    mandatory: true,
    description: 'Dealer landed cost. The system stores this as DLC.'
  }
];

const CATALOGUE_OPTIONAL_COLUMNS = [
  {
    header: 'MOQ',
    key: 'moq',
    aliases: ['Minimum Order Quantity', 'Minimum Order Qty', 'Min Order Qty', 'Primary MOQ'],
    mandatory: false,
    description: 'Minimum order quantity for the part. Use MOQ-only import mode to update this field without changing prices.'
  },
  {
    header: 'Superceeded By',
    key: 'superceededBy',
    aliases: ['Superceded By', 'Superseeded By', 'Superseded By'],
    mandatory: false,
    description: 'Legacy replacement part number.'
  },
  {
    header: 'Part Group',
    key: 'partGroup',
    aliases: ['Part Group Name'],
    mandatory: false,
    description: 'Legacy part group column accepted for older uploads.'
  },
  {
    header: 'GST Category',
    key: 'gstCategory',
    aliases: ['GST', 'Tax Category'],
    mandatory: false,
    description: 'GST category or tax group.'
  },
  {
    header: 'Split Flag',
    key: 'splitFlag',
    aliases: ['Split'],
    mandatory: false,
    description: 'Legacy split flag column.'
  }
];

const CATALOGUE_FIELD_DEFINITIONS = [...CATALOGUE_COLUMNS, ...CATALOGUE_OPTIONAL_COLUMNS];
const CATALOGUE_TEMPLATE_COLUMNS = CATALOGUE_COLUMNS.filter((column) => column.mandatory || column.key);
const COLUMN_BY_HEADER = new Map();

CATALOGUE_FIELD_DEFINITIONS.forEach((column) => {
  [column.header, ...(column.aliases || [])].forEach((alias) => {
    const normalized = normalizeHeader(alias);
    if (!COLUMN_BY_HEADER.has(normalized)) COLUMN_BY_HEADER.set(normalized, column);
  });
});

function normalizeHeader(value) {
  return cleanText(value).replace(/\s+/g, ' ').toUpperCase();
}

function normalizeCatalogueImportMode(value = '') {
  const mode = cleanText(value).toLowerCase().replace(/_/g, '-');
  if (['add-missing', 'missing', 'missing-only', 'insert-missing', 'new-only'].includes(mode)) return 'add-missing';
  if (['price-only', 'prices-only', 'price', 'prices', 'mrp-dlc', 'mrp-dlc-only', 'update-prices'].includes(mode)) return 'price-only';
  if (['moq-only', 'moq', 'minimum-order-quantity', 'update-moq'].includes(mode)) return 'moq-only';
  if (['replace', 'delete-reupload', 'delete-and-reupload'].includes(mode)) return 'replace';
  return 'upsert';
}

function requiredCatalogueKeysForMode(mode) {
  const normalizedMode = normalizeCatalogueImportMode(mode);
  if (normalizedMode === 'price-only') return new Set(['partNumber', 'mrp', 'dlc']);
  if (normalizedMode === 'moq-only') return new Set(['partNumber', 'moq']);
  return new Set(CATALOGUE_FIELD_DEFINITIONS.filter((column) => column.mandatory).map((column) => column.key));
}

function cellValue(cell) {
  if (!cell) return '';
  const value = cell.value;
  if (value && typeof value === 'object') {
    if (value.text !== undefined) return value.text;
    if (value.result !== undefined) return value.result;
    if (Array.isArray(value.richText)) return value.richText.map((item) => item.text || '').join('');
    if (value.hyperlink && value.text) return value.text;
  }
  return value === undefined || value === null ? '' : value;
}

function displayCellValue(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return cleanText(JSON.stringify(value));
  return value;
}

function splitCsvLine(line) {
  const cells = [];
  let current = '';
  let quoted = false;
  const delimiter = line.includes('\t') ? '\t' : ',';
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    const next = line[index + 1];
    if (char === '"' && quoted && next === '"') {
      current += '"';
      index += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === delimiter && !quoted) {
      cells.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current);
  return cells;
}

function buildParsedRows(headers, rawRows, sourceSheetName = '', options = {}) {
  const requiredKeys = requiredCatalogueKeysForMode(options.mode);
  const columns = headers.map((header, index) => {
    const originalHeader = cleanText(header) || `Column ${index + 1}`;
    const expected = COLUMN_BY_HEADER.get(normalizeHeader(originalHeader));
    return {
      index,
      originalHeader,
      normalizedHeader: normalizeHeader(originalHeader),
      key: expected ? expected.key : '',
      mandatory: expected ? Boolean(expected.mandatory) : false
    };
  });
  const mappedColumns = columns.filter((column) => column.key);
  const columnsByKey = new Map();
  mappedColumns.forEach((column) => {
    if (!columnsByKey.has(column.key)) columnsByKey.set(column.key, []);
    columnsByKey.get(column.key).push(column);
  });
  const duplicateColumns = Array.from(columnsByKey.values()).filter((items) => items.length > 1);
  if (duplicateColumns.length) {
    const duplicateNames = Array.from(new Set(duplicateColumns.flatMap((items) => items.map((item) => item.originalHeader || item.key))));
    const error = new Error(`Duplicate catalogue columns: ${duplicateNames.join(', ')}`);
    error.statusCode = 400;
    error.duplicateColumns = duplicateNames;
    throw error;
  }
  const missingColumns = CATALOGUE_FIELD_DEFINITIONS
    .filter((column) => requiredKeys.has(column.key) && !columnsByKey.has(column.key))
    .map((column) => column.header);
  if (missingColumns.length) {
    const error = new Error(`Missing catalogue columns: ${missingColumns.join(', ')}`);
    error.statusCode = 400;
    error.missingColumns = missingColumns;
    throw error;
  }
  return {
    columns,
    sourceSheetName,
    rows: rawRows.map((rawRow) => ({
      rowNumber: rawRow.rowNumber,
      originalValues: columns.map((column) => displayCellValue(rawRow.values[column.index])),
      values: Object.fromEntries(columns.filter((column) => column.key).map((column) => [column.key, rawRow.values[column.index]]))
    }))
  };
}

function parseCsv(buffer, options = {}) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer || ''));
  const text = bytes.subarray(0, 2).equals(Buffer.from([0xFF, 0xFE]))
    ? bytes.subarray(2).toString('utf16le')
    : bytes.toString('utf8');
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return buildParsedRows([], [], '', options);
  const headers = splitCsvLine(lines[0]);
  const rows = lines.slice(1).map((line, index) => ({ rowNumber: index + 2, values: splitCsvLine(line) }));
  return buildParsedRows(headers, rows, 'CSV', options);
}

async function parseXlsx(buffer, options = {}) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = workbook.worksheets[0];
  if (!sheet) {
    const error = new Error('The uploaded workbook does not contain a worksheet');
    error.statusCode = 400;
    throw error;
  }
  const headerRow = sheet.getRow(1);
  const maxColumn = Math.max(headerRow.cellCount, headerRow.actualCellCount);
  const headers = Array.from({ length: maxColumn }, (_, index) => cellValue(headerRow.getCell(index + 1)));
  let lastDataRow = sheet.rowCount;
  while (lastDataRow > 1) {
    const row = sheet.getRow(lastDataRow);
    const hasValue = headers.some((_, index) => cleanText(cellValue(row.getCell(index + 1))) !== '');
    if (hasValue) break;
    lastDataRow -= 1;
  }
  const rows = [];
  for (let rowNumber = 2; rowNumber <= lastDataRow; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    rows.push({
      rowNumber,
      values: headers.map((_, index) => cellValue(row.getCell(index + 1)))
    });
  }
  return buildParsedRows(headers, rows, sheet.name || 'Sheet1', options);
}

function parseLegacyExcel(buffer, options = {}) {
  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, raw: true });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    const error = new Error('The uploaded workbook does not contain a worksheet');
    error.statusCode = 400;
    throw error;
  }
  const matrix = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, defval: '', blankrows: true, raw: true });
  const headers = matrix[0] || [];
  let lastIndex = matrix.length - 1;
  while (lastIndex > 0 && !(matrix[lastIndex] || []).some((value) => cleanText(value) !== '')) lastIndex -= 1;
  const rows = matrix.slice(1, lastIndex + 1).map((values, index) => ({ rowNumber: index + 2, values }));
  return buildParsedRows(headers, rows, sheetName, options);
}

async function parseCatalogueUpload(file, options = {}) {
  if (!file || !file.buffer || !file.buffer.length) {
    const error = new Error('Select a catalogue file to upload');
    error.statusCode = 400;
    throw error;
  }
  if (file.size > MAX_UPLOAD_BYTES || file.buffer.length > MAX_UPLOAD_BYTES) {
    const error = new Error(`Catalogue file exceeds the ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB upload limit`);
    error.statusCode = 413;
    throw error;
  }
  const lowerName = cleanText(file.originalname).toLowerCase();
  if (lowerName.endsWith('.csv') || file.mimetype === 'text/csv') return parseCsv(file.buffer, options);
  if (lowerName.endsWith('.xls')) return parseLegacyExcel(file.buffer, options);
  if (!lowerName.endsWith('.xlsx')) {
    const error = new Error('Only .xlsx, .xls, and .csv catalogue files are supported');
    error.statusCode = 400;
    throw error;
  }
  return parseXlsx(file.buffer, options);
}

function parseNumeric(value, fieldName, { required = false, blankError = `${fieldName} is mandatory`, invalidError = `${fieldName} must be numeric` } = {}) {
  const text = cleanText(value);
  if (!text) {
    if (required) return { error: blankError };
    return { value: 0 };
  }
  const normalized = text.replace(/,/g, '');
  const number = Number(normalized);
  if (!Number.isFinite(number)) return { error: invalidError };
  return { value: number };
}

function activeStatus(value) {
  const text = cleanText(value).toUpperCase();
  if (!text) return true;
  return !['N', 'NO', 'FALSE', '0', 'INACTIVE', 'DISABLED'].includes(text);
}

function upper(value) {
  return cleanText(value).toUpperCase();
}

function canonicalCatalogueFailureReason(reason) {
  const text = cleanText(reason);
  if (!text) return 'Unknown failure';
  const normalized = text.toUpperCase();
  if (normalized.startsWith('DATABASE INSERT ERROR') || normalized.startsWith('DATABASE IMPORT FAILED')) return 'Database insert error';
  if (normalized.startsWith('MISSING PART NUMBER') || normalized.startsWith('PART NUMBER IS MANDATORY')) return 'Missing Part Number';
  if (normalized.startsWith('BLANK MANDATORY FIELDS') || normalized.startsWith('BLANK ROW')) return 'Blank mandatory fields';
  if (normalized.startsWith('INVALID MRP/DLC')) return 'Invalid MRP/DLC';
  if (normalized.startsWith('INVALID MOQ')) return 'Invalid MOQ';
  if (normalized.startsWith('DUPLICATE CONFLICT') || normalized.startsWith('DUPLICATE PART NUMBER')) return 'Duplicate conflict';
  if (normalized.startsWith('PART ALREADY EXISTS')) return 'Already exists in part master';
  if (normalized.startsWith('PART NOT FOUND')) return 'Part not found in master catalogue';
  return text;
}

function createUploadProgressReporter(onProgress) {
  if (typeof onProgress !== 'function') return null;
  let lastSignature = '';
  return (progress = {}, { force = false } = {}) => {
    const payload = { ...progress };
    if (payload.percent !== undefined) {
      const percent = Number(payload.percent);
      payload.percent = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0;
    }
    const signature = JSON.stringify([
      payload.stage || '',
      payload.percent || 0,
      payload.processedRows || 0,
      payload.totalRows || 0,
      payload.acceptedRowsCount || 0,
      payload.savedRowsCount || 0,
      payload.failedRowsCount || 0,
      payload.message || ''
    ]);
    if (!force && signature === lastSignature) return;
    lastSignature = signature;
    onProgress(payload);
  };
}

function betterCatalogueRow(existing = null, candidate = null) {
  if (!existing) return { winner: candidate, loser: null };
  if (!candidate) return { winner: existing, loser: null };
  const existingMrp = Number(existing.mapped && existing.mapped.mrp || 0);
  const candidateMrp = Number(candidate.mapped && candidate.mapped.mrp || 0);
  if (candidateMrp > existingMrp) return { winner: candidate, loser: existing };
  if (candidateMrp < existingMrp) return { winner: existing, loser: candidate };
  if (Number(candidate.rowNumber || 0) > Number(existing.rowNumber || 0)) return { winner: candidate, loser: existing };
  return { winner: existing, loser: candidate };
}

function positivePrice(value) {
  const number = Number(String(value === undefined || value === null || value === '' ? 0 : value).replace(/,/g, '').trim());
  return Number.isFinite(number) && number > 0 ? number : 0;
}

// A zero MRP/DLC in a supplier file represents an unavailable price, not a
// valid replacement price. Preserve the last verified value independently for
// each field so a partial supplier update cannot erase a usable MRP or DLC.
// This runs before both the Part Master and its price-history row are written.
function preserveVerifiedPrices(rows = [], existingRows = []) {
  const existingByPart = new Map(existingRows
    .map((row) => [normalizePartNumber(row.normalizedPartNumber || row.partNumber || ''), row])
    .filter(([partNumber]) => Boolean(partNumber)));
  let protectedFieldsCount = 0;
  rows.forEach((row) => {
    const existing = existingByPart.get(normalizePartNumber(row?.mapped?.normalizedPartNumber || row?.mapped?.partNumber || ''));
    if (!existing || !row?.mapped) return;
    ['mrp', 'dlc'].forEach((field) => {
      const incoming = positivePrice(row.mapped[field]);
      const established = positivePrice(existing[field]);
      if (!incoming && established) {
        row.mapped[field] = established;
        protectedFieldsCount += 1;
      }
    });
  });
  return protectedFieldsCount;
}

function validateCatalogueRows(parsed, sourceFileName = '', options = {}) {
  const onProgress = typeof options === 'function' ? options : options.onProgress;
  const emit = createUploadProgressReporter(onProgress);
  const importMode = normalizeCatalogueImportMode(options.mode);
  const requireDescription = !['price-only', 'moq-only'].includes(importMode);
  const acceptedRows = [];
  const failedRows = [];
  const duplicateRows = [];
  const skippedRows = [];
  const winnersByPart = new Map();
  let missingMandatoryFieldsCount = 0;
  const totalRows = parsed.rows.length;
  const progressStep = Math.max(250, Math.ceil(Math.max(totalRows, 1) / 100));

  if (emit) {
    emit({
      stage: 'validating',
      percent: 5,
      processedRows: 0,
      totalRows,
      fileRowsCount: totalRows,
      acceptedRowsCount: 0,
      failedRowsCount: 0,
      duplicateRowsCount: 0,
      skippedRowsCount: 0,
      message: `Parsing ${totalRows.toLocaleString('en-IN')} file row${totalRows === 1 ? '' : 's'}`
    }, { force: true });
  }

  parsed.rows.forEach((row, index) => {
    const hasAnyValue = row.originalValues.some((value) => cleanText(value) !== '');
    if (!hasAnyValue) {
      skippedRows.push({ ...row, status: 'SKIPPED', reason: 'Blank mandatory fields' });
    } else {
      const partNumber = normalizePartNumber(row.values.partNumber);
      const partDescription = upper(row.values.partDescription);
      const mrp = parseNumeric(row.values.mrp, 'MRP', {
        required: importMode !== 'moq-only',
        blankError: 'Blank mandatory fields',
        invalidError: 'Invalid MRP/DLC'
      });
      const dlc = parseNumeric(row.values.dlc, 'DLP', {
        required: importMode !== 'moq-only',
        blankError: 'Blank mandatory fields',
        invalidError: 'Invalid MRP/DLC'
      });
      const moq = parseNumeric(row.values.moq, 'MOQ', {
        required: importMode === 'moq-only',
        blankError: 'Blank mandatory fields',
        invalidError: 'Invalid MOQ'
      });
      let failureReason = '';
      if (!partNumber) {
        failureReason = 'Missing Part Number';
      } else if ((requireDescription && !partDescription) || mrp.error === 'Blank mandatory fields' || dlc.error === 'Blank mandatory fields') {
        failureReason = 'Blank mandatory fields';
      } else if (mrp.error || dlc.error) {
        failureReason = 'Invalid MRP/DLC';
      } else if (moq.error) {
        failureReason = 'Invalid MOQ';
      }
      if (failureReason) missingMandatoryFieldsCount += 1;
      if (failureReason) {
        failedRows.push({
          ...row,
          status: 'FAILED',
          reason: failureReason,
          validationErrors: [failureReason]
        });
      } else {
        const mapped = {
          partNumber,
          normalizedPartNumber: partNumber,
          partDescription,
          activeFlag: upper(row.values.activeFlag) || 'Y',
          activeStatus: activeStatus(row.values.activeFlag),
          productCategory: upper(row.values.productCategory),
          productGroup: upper(row.values.productGroup),
          partSubGroup: upper(row.values.partSubGroup),
          model: upper(row.values.model),
          manufacturingYear: upper(row.values.manufacturingYear),
          productType: upper(row.values.productType),
          superceededBy: upper(row.values.superceededBy),
          partGroup: upper(row.values.partGroup),
          gstCategory: upper(row.values.gstCategory),
          splitFlag: upper(row.values.splitFlag),
          mrp: mrp.value,
          dlc: dlc.value,
          moq: moq.value,
          sourceFileName,
          uploadedAt: new Date()
        };
        const grouping = applyProductGroup(mapped, { force: false });
        mapped.productGroup = grouping.productGroup;
        mapped.partSubGroup = grouping.partSubGroup;
        const candidate = { ...row, mapped };
        const existing = winnersByPart.get(partNumber) || null;
        if (!existing) {
          winnersByPart.set(partNumber, candidate);
        } else {
          const { winner, loser } = betterCatalogueRow(existing, candidate);
          if (loser) {
            duplicateRows.push({
              ...loser,
              status: 'DUPLICATE',
              reason: 'Duplicate conflict',
              duplicateOfRowNumber: winner.rowNumber
            });
          }
          winnersByPart.set(partNumber, winner);
        }
      }
    }

    if (emit && (index === 0 || (index + 1) % progressStep === 0 || index + 1 === totalRows)) {
      const processed = index + 1;
      const percent = totalRows ? 5 + ((processed / totalRows) * 35) : 40;
      emit({
        stage: 'validating',
        percent,
        processedRows: processed,
        totalRows,
        fileRowsCount: totalRows,
        acceptedRowsCount: winnersByPart.size,
        failedRowsCount: failedRows.length,
        duplicateRowsCount: duplicateRows.length,
        skippedRowsCount: skippedRows.length,
        message: `Validated ${processed.toLocaleString('en-IN')} of ${totalRows.toLocaleString('en-IN')} file rows`
      });
    }
  });

  winnersByPart.forEach((value) => acceptedRows.push(value));

  if (emit) {
    emit({
      stage: 'validation-complete',
      percent: 40,
      processedRows: totalRows,
      totalRows,
      fileRowsCount: totalRows,
      acceptedRowsCount: acceptedRows.length,
      failedRowsCount: failedRows.length,
      duplicateRowsCount: duplicateRows.length,
      skippedRowsCount: skippedRows.length,
      message: `Validation complete. Accepted ${acceptedRows.length.toLocaleString('en-IN')} rows`
    }, { force: true });
  }

  return {
    ...parsed,
    acceptedRows,
    failedRows,
    duplicateRows,
    skippedRows,
    missingMandatoryFieldsCount
  };
}

function chunks(items, size = BULK_CHUNK_SIZE) {
  const output = [];
  for (let index = 0; index < items.length; index += size) output.push(items.slice(index, index + size));
  return output;
}

async function loadExistingPartNumbers(partNumbers) {
  const existing = new Set();
  for (const partChunk of chunks(partNumbers)) {
    const rows = await MasterCatalogue.find({ normalizedPartNumber: { $in: partChunk } }).select('normalizedPartNumber').lean();
    rows.forEach((row) => existing.add(normalizePartNumber(row.normalizedPartNumber)));
  }
  return existing;
}

function errorMessage(error) {
  return cleanText(error && (error.errmsg || error.message || error.code)) || 'Database write failed';
}

async function writeRowsInChunks(Model, rows, operationForRow, options = {}) {
  const onProgress = typeof options === 'function' ? options : options.onProgress;
  const emit = createUploadProgressReporter(onProgress);
  const stage = cleanText(options.stage || 'writing');
  const label = cleanText(options.label || Model.modelName || 'rows') || 'rows';
  const totalRows = rows.length;
  const successfulRows = [];
  const failedRows = [];
  const progressStart = Number.isFinite(Number(options.progressStart)) ? Number(options.progressStart) : 0;
  const progressSpan = Number.isFinite(Number(options.progressSpan)) ? Number(options.progressSpan) : 100;
  const startMessage = cleanText(options.startMessage || `Saving ${label}...`);
  const completeMessage = cleanText(options.completeMessage || `${label} saved`);

  if (emit) {
    emit({
      stage: stage ? `${stage}:start` : 'writing:start',
      percent: progressStart,
      processedRows: 0,
      totalRows,
      savedRowsCount: 0,
      failedRowsCount: 0,
      message: startMessage
    }, { force: true });
  }

  if (!totalRows) {
    if (emit) {
      emit({
        stage: stage ? `${stage}:complete` : 'writing:complete',
        percent: progressStart + progressSpan,
        processedRows: 0,
        totalRows: 0,
        savedRowsCount: 0,
        failedRowsCount: 0,
        message: completeMessage
      }, { force: true });
    }
    return { successfulRows, failedRows };
  }

  for (const rowChunk of chunks(rows)) {
    const operations = rowChunk.map(operationForRow);
    try {
      await Model.bulkWrite(operations, { ordered: false });
      successfulRows.push(...rowChunk);
    } catch (error) {
      const writeErrors = Array.isArray(error.writeErrors) ? error.writeErrors : [];
      const failedIndexes = new Map(writeErrors.map((item) => [Number(item.index), errorMessage(item.err || item)]));
      for (let index = 0; index < rowChunk.length; index += 1) {
        if (!failedIndexes.has(index) && writeErrors.length) {
          successfulRows.push(rowChunk[index]);
          continue;
        }
        const operation = operations[index].updateOne;
        try {
          await Model.updateOne(operation.filter, operation.update, { upsert: operation.upsert });
          successfulRows.push(rowChunk[index]);
        } catch (retryError) {
          failedRows.push({ row: rowChunk[index], reason: errorMessage(retryError) || failedIndexes.get(index) });
        }
      }
    }

    if (emit) {
      const processedRows = Math.min(totalRows, successfulRows.length + failedRows.length);
      const percent = progressStart + (progressSpan * (processedRows / totalRows));
      emit({
        stage,
        percent,
        processedRows,
        totalRows,
        savedRowsCount: successfulRows.length,
        failedRowsCount: failedRows.length,
        message: `${cleanText(options.progressMessagePrefix || 'Saved')} ${processedRows.toLocaleString('en-IN')} of ${totalRows.toLocaleString('en-IN')} ${label}`
      });
    }
  }

  if (emit) {
    emit({
      stage: stage ? `${stage}:complete` : 'writing:complete',
      percent: progressStart + progressSpan,
      processedRows: totalRows,
      totalRows,
      savedRowsCount: successfulRows.length,
      failedRowsCount: failedRows.length,
      message: completeMessage
    }, { force: true });
  }
  return { successfulRows, failedRows };
}

async function appendUploadLog(payload) {
  try {
    await fs.promises.mkdir(path.dirname(UPLOAD_LOG), { recursive: true });
    await fs.promises.appendFile(UPLOAD_LOG, `${JSON.stringify({ timestamp: new Date().toISOString(), ...payload })}\n`, 'utf8');
  } catch (error) {
    console.error('Catalogue upload logging failed:', error.message);
  }
}

function safeFailureId(value) {
  const id = cleanText(value);
  return /^[a-f0-9-]{36}$/i.test(id) ? id : '';
}

function failureFilePath(id) {
  const safeId = safeFailureId(id);
  return safeId ? path.join(FAILURE_DIR, `${safeId}.xlsx`) : '';
}

async function cleanupFailureFiles() {
  try {
    await fs.promises.mkdir(FAILURE_DIR, { recursive: true });
    const entries = await fs.promises.readdir(FAILURE_DIR, { withFileTypes: true });
    await Promise.all(entries.filter((entry) => entry.isFile() && entry.name.endsWith('.xlsx')).map(async (entry) => {
      const target = path.join(FAILURE_DIR, entry.name);
      const stat = await fs.promises.stat(target);
      if (Date.now() - stat.mtimeMs > FAILURE_RETENTION_MS) await fs.promises.unlink(target);
    }));
  } catch (error) {
    console.warn('Catalogue failed-row cleanup skipped:', error.message);
  }
}

async function purgeFailureFiles() {
  try {
    await fs.promises.mkdir(FAILURE_DIR, { recursive: true });
    const entries = await fs.promises.readdir(FAILURE_DIR, { withFileTypes: true });
    await Promise.all(entries.filter((entry) => entry.isFile() && entry.name.endsWith('.xlsx')).map(async (entry) => {
      await fs.promises.unlink(path.join(FAILURE_DIR, entry.name));
    }));
  } catch (error) {
    console.warn('Catalogue failed-row purge skipped:', error.message);
  }
}

function catalogueFieldReference() {
  return CATALOGUE_FIELD_DEFINITIONS.map((column) => ({
    field: column.key,
    label: column.header,
    aliases: [column.header, ...(column.aliases || [])],
    mandatory: Boolean(column.mandatory),
    description: column.description || ''
  }));
}

function templateWidth(column) {
  return Math.max(14, Math.min(34, (column.header || '').length + 4));
}

function styleTemplateHeader(row) {
  row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153A5B' } };
  row.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
}

async function createCatalogueTemplateWorkbook() {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Daksh Inventory v2';
  workbook.created = new Date();
  workbook.modified = new Date();

  const templateSheet = workbook.addWorksheet('Part Master Template');
  templateSheet.columns = CATALOGUE_TEMPLATE_COLUMNS.map((column) => ({
    header: column.header,
    key: column.key,
    width: templateWidth(column)
  }));
  templateSheet.views = [{ state: 'frozen', ySplit: 1 }];
  templateSheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: templateSheet.columnCount } };
  styleTemplateHeader(templateSheet.getRow(1));
  templateSheet.getRow(1).height = 22;

  const referenceSheet = workbook.addWorksheet('Required Fields');
  referenceSheet.columns = [
    { header: 'Column Name', key: 'label', width: 28 },
    { header: 'Required', key: 'mandatory', width: 12 },
    { header: 'Accepted Headers', key: 'aliases', width: 54 },
    { header: 'Description', key: 'description', width: 60 }
  ];
  catalogueFieldReference().forEach((column) => {
    referenceSheet.addRow({
      label: column.label,
      mandatory: column.mandatory ? 'Yes' : 'No',
      aliases: column.aliases.join(', '),
      description: column.description
    });
  });
  styleTemplateHeader(referenceSheet.getRow(1));
  referenceSheet.getRow(1).height = 22;
  referenceSheet.views = [{ state: 'frozen', ySplit: 1 }];
  referenceSheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, referenceSheet.rowCount), column: referenceSheet.columnCount } };
  referenceSheet.eachRow((row, rowNumber) => {
    if (rowNumber > 1) row.alignment = { vertical: 'top', wrapText: true };
  });

  return workbook;
}

async function createFailedRowsWorkbook(validation, nonImportedRows) {
  await cleanupFailureFiles();
  const id = crypto.randomUUID();
  const target = failureFilePath(id);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Daksh Inventory v2';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet('Failed Rows');
  const originalHeaders = validation.columns.map((column) => column.originalHeader);
  sheet.columns = [
    { header: 'Excel Row', key: 'excelRow', width: 12 },
    ...originalHeaders.map((header, index) => ({ header, key: `source${index}`, width: Math.min(32, Math.max(12, header.length + 2)) })),
    { header: 'Row Status', key: 'rowStatus', width: 15 },
    { header: 'Error Reason', key: 'errorReason', width: 55 }
  ];
  const rowsToWrite = nonImportedRows.length ? nonImportedRows : [{
    rowNumber: '',
    status: 'INFO',
    reason: 'No failed rows in this upload',
    originalValues: []
  }];
  rowsToWrite.forEach((row) => {
    const record = { excelRow: row.rowNumber, rowStatus: row.status || 'FAILED', errorReason: row.reason || 'Upload failed' };
    originalHeaders.forEach((header, index) => {
      record[`source${index}`] = row.originalValues[index] === undefined ? '' : row.originalValues[index];
    });
    sheet.addRow(record);
  });
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153A5B' } };
  header.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, sheet.rowCount), column: sheet.columnCount } };
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber > 1) row.alignment = { vertical: 'top', wrapText: true };
  });
  await fs.promises.mkdir(FAILURE_DIR, { recursive: true });
  await workbook.xlsx.writeFile(target);
  return id;
}

function summaryFrom(validation, successfulRows, persistenceFailures, existingSet, priceHistoryRowsCount, priceHistoryFailedRowsCount, currentMasterRecordCount, modeSkippedRows = []) {
  const databaseFailedRows = persistenceFailures.map(({ row, reason }) => ({
    ...row,
    status: 'FAILED',
    reason: 'Database insert error',
    databaseError: reason
  }));
  const importedRowsCount = successfulRows.length;
  const insertedRowsCount = successfulRows.filter((row) => !existingSet.has(row.mapped.normalizedPartNumber)).length;
  const updatedRowsCount = importedRowsCount - insertedRowsCount;
  const fileRowsCount = validation.rows.length;
  const duplicateRowsCount = validation.duplicateRows.length;
  const modeSkippedRowsCount = modeSkippedRows.length;
  const skippedRowsCount = validation.skippedRows.length + modeSkippedRowsCount;
  const failedRows = validation.failedRows.concat(databaseFailedRows);
  const skippedRows = validation.skippedRows.concat(modeSkippedRows);
  const nonImportedRows = failedRows.concat(skippedRows).concat(validation.duplicateRows);
  const failureReasons = failureReasonCounts(failedRows);
  const skippedReasons = failureReasonCounts(skippedRows);
  const missingPartNumberCount = Number(failureReasons['Missing Part Number'] || 0);
  const blankMandatoryFieldsCount = Number(failureReasons['Blank mandatory fields'] || 0);
  const invalidMrpDlcCount = Number(failureReasons['Invalid MRP/DLC'] || 0);
  const invalidMoqCount = Number(failureReasons['Invalid MOQ'] || 0);
  const duplicateConflictCount = Number(failureReasons['Duplicate conflict'] || 0);
  const databaseInsertErrorCount = Number(failureReasons['Database insert error'] || 0);
  const missingMandatoryFieldsCount = missingPartNumberCount + blankMandatoryFieldsCount;
  const accountedRowsCount = importedRowsCount + duplicateRowsCount + failedRows.length + skippedRows.length;
  const accountingGapCount = fileRowsCount - accountedRowsCount;
  return {
    fileRowsCount,
    totalRowsCount: fileRowsCount,
    importedRowsCount,
    savedRowsCount: importedRowsCount,
    failedRowsCount: failedRows.length,
    duplicateRowsCount,
    duplicateMergedRowsCount: duplicateRowsCount,
    skippedRowsCount,
    modeSkippedRowsCount,
    blankRowsCount: validation.skippedRows.length,
    insertedRowsCount,
    updatedRowsCount,
    missingMandatoryFieldsCount,
    missingPartNumberCount,
    blankMandatoryFieldsCount,
    invalidMrpDlcCount,
    invalidMoqCount,
    duplicateConflictCount,
    databaseInsertErrorCount,
    priceHistoryRowsCount,
    priceHistoryFailedRowsCount,
    currentMasterRecordCount,
    finalMasterRecordCount: currentMasterRecordCount,
    masterCatalogueCount: currentMasterRecordCount,
    totalRowsUploaded: validation.rows.length,
    uploadedRowsCount: validation.rows.length,
    importedCount: importedRowsCount,
    uniquePartsCount: importedRowsCount,
    updatedDuplicateCount: updatedRowsCount,
    duplicateSkippedRows: duplicateRowsCount,
    skippedInvalidRowsCount: nonImportedRows.length,
    nonImportedRows,
    nonImportedRowsCount: nonImportedRows.length,
    failureReasons,
    skippedReasons,
    accountedRowsCount,
    accountingGapCount,
    rowCountMismatch: fileRowsCount !== accountedRowsCount
  };
}

function failureReasonCounts(rows = []) {
  return rows.reduce((counts, row) => {
    const reason = canonicalCatalogueFailureReason(row.reason);
    counts[reason] = (counts[reason] || 0) + 1;
    return counts;
  }, {});
}

function uploadRowResults(validation, successfulRows = [], failedRows = [], modeSkippedRows = [], existingRows = [], importMode = '') {
  const existingByPart = new Map(existingRows.map((row) => [normalizePartNumber(row.normalizedPartNumber || row.partNumber), row]));
  const results = new Map();
  const mark = (row, status, reason = '', duplicateOfRow = null) => {
    if (!row) return;
    const values = row.mapped || row.values || {};
    const partNumber = normalizePartNumber(values.normalizedPartNumber || values.partNumber || values.partNo || '');
    const existing = existingByPart.get(partNumber) || {};
    const rowNumber = Number(row.rowNumber) || 0;
    if (!rowNumber) return;
    results.set(rowNumber, {
      excelRowNumber: rowNumber,
      partNumber: values.partNumber || values.partNo || partNumber,
      description: values.partDescription || values.description || values.partName || '',
      productCategory: values.productCategory || values.category || '',
      productGroup: values.productGroup || '',
      partSubGroup: values.partSubGroup || values.productSubGroup || '',
      model: values.model || '',
      manufacturingYear: values.manufacturingYear || values.year || '',
      uploadedValues: {
        mrp: values.mrp ?? null, dlc: values.dlc ?? values.dlp ?? null, moq: values.moq ?? null,
        productCategory: values.productCategory || values.category || '', productGroup: values.productGroup || '',
        partSubGroup: values.partSubGroup || values.productSubGroup || '', model: values.model || '',
        manufacturingYear: values.manufacturingYear || values.year || ''
      },
      existingValues: existing.normalizedPartNumber ? {
        mrp: existing.mrp ?? null, dlc: existing.dlc ?? null, moq: existing.moq ?? null,
        productCategory: existing.productCategory || existing.category || '', productGroup: existing.productGroup || '',
        partSubGroup: existing.partSubGroup || existing.productSubGroup || '', model: existing.model || '',
        manufacturingYear: existing.manufacturingYear || existing.year || ''
      } : {},
      status,
      reason: reason || '',
      duplicateOfRow: duplicateOfRow || row.duplicateOfRowNumber || null
    });
  };
  (validation.rows || []).forEach((row) => mark(row, 'SKIPPED', 'Blank or ignored row'));
  (validation.failedRows || []).forEach((row) => mark(row, 'FAILED', row.reason || 'Invalid record'));
  (validation.skippedRows || []).forEach((row) => mark(row, 'SKIPPED', row.reason || 'Skipped'));
  (validation.duplicateRows || []).forEach((row) => mark(row, 'DUPLICATE', row.reason || 'Duplicate within uploaded file'));
  (modeSkippedRows || []).forEach((row) => mark(row, 'SKIPPED', row.reason || 'Skipped by upload mode'));
  (successfulRows || []).forEach((row) => {
    const partNumber = normalizePartNumber(row?.mapped?.normalizedPartNumber || row?.mapped?.partNumber);
    const updatedExisting = importMode === 'price-only' || importMode === 'moq-only'
      || (importMode !== 'add-missing' && existingByPart.has(partNumber));
    mark(row, updatedExisting ? 'UPDATED' : 'INSERTED');
  });
  (failedRows || []).forEach(({ row, reason }) => mark(row, 'FAILED', reason || 'Database validation failure'));
  return [...results.values()].sort((left, right) => left.excelRowNumber - right.excelRowNumber);
}

async function importCatalogue(file, options = {}) {
  const sourceFileName = cleanText(file && file.originalname);
  const importMode = options.replaceExisting ? 'replace' : normalizeCatalogueImportMode(options.mode || options.importMode);
  const emit = createUploadProgressReporter(options.onProgress);

  if (emit) {
    emit({
      stage: 'received',
      percent: 0,
      processedRows: 0,
      totalRows: 0,
      savedRowsCount: 0,
      failedRowsCount: 0,
      message: 'File received. Parsing catalogue...'
    }, { force: true });
  }

  const parsed = await parseCatalogueUpload(file, { mode: importMode });

  if (emit) {
    emit({
      stage: 'parsed',
      percent: 3,
      processedRows: 0,
      totalRows: parsed.rows.length,
      savedRowsCount: 0,
      failedRowsCount: 0,
      message: `Parsed ${parsed.rows.length.toLocaleString('en-IN')} file rows`
    });
  }

  const validation = validateCatalogueRows(parsed, sourceFileName, { onProgress: options.onProgress, mode: importMode });
  const validationIssueCount = validation.failedRows.length + validation.duplicateRows.length + validation.skippedRows.length;
  if (options.rejectOnValidationIssues && validationIssueCount) {
    const currentMasterRecordCount = await MasterCatalogue.countDocuments({});
    const summary = summaryFrom(validation, [], [], new Set(), 0, 0, currentMasterRecordCount);
    summary.importMode = importMode;
    summary.uploadRowResults = uploadRowResults(validation, [], [], [], [], importMode);
    summary.failureDownloadId = await createFailedRowsWorkbook(validation, summary.nonImportedRows);
    delete summary.nonImportedRows;
    summary.blocked = true;
    if (emit) {
      emit({
        stage: 'validation-blocked',
        percent: 100,
        processedRows: validation.rows.length,
        totalRows: validation.rows.length,
        savedRowsCount: 0,
        failedRowsCount: validationIssueCount,
        message: 'Upload blocked by validation errors'
      }, { force: true });
    }
    await appendUploadLog({
      event: 'catalogue-upload-blocked',
      sourceFileName,
      ...summary,
      failureReasons: failureReasonCounts(validation.failedRows),
      skippedReasons: failureReasonCounts(validation.skippedRows)
    });
    return summary;
  }

  const partNumbers = validation.acceptedRows.map((row) => row.mapped.normalizedPartNumber);
  // Read established prices before any replacement upload removes the old
  // catalogue. This is deliberately independent of MOQ preservation: prices
  // are protected only when the incoming field is unavailable (zero/blank).
  const existingPriceRows = partNumbers.length
    ? await MasterCatalogue.find({ normalizedPartNumber: { $in: partNumbers } })
      .select('normalizedPartNumber partNumber partDescription productCategory productGroup partSubGroup productSubGroup model manufacturingYear year mrp dlc moq').lean()
    : [];
  const protectedPriceFieldsCount = preserveVerifiedPrices(validation.acceptedRows, existingPriceRows);
  // Replacement uploads first remove the catalogue. Capture established MOQ
  // values before that happens so neither an administrator nor a user can
  // alter MOQ by using the replace workflow.
  const establishedMoqByPart = new Map();
  if (options.replaceExisting && partNumbers.length) {
    const existingMoqRows = await MasterCatalogue.find({ normalizedPartNumber: { $in: partNumbers } })
      .select('normalizedPartNumber moq').lean();
    existingMoqRows.forEach((record) => {
      const partNumber = String(record.normalizedPartNumber || '').trim();
      if (partNumber) establishedMoqByPart.set(partNumber, record.moq);
    });
    validation.acceptedRows.forEach((row) => {
      if (establishedMoqByPart.has(row.mapped.normalizedPartNumber)) {
        row.mapped.moq = establishedMoqByPart.get(row.mapped.normalizedPartNumber);
      }
    });
  }
  const existingSet = options.replaceExisting ? new Set() : await loadExistingPartNumbers(partNumbers);
  let masterRows = validation.acceptedRows;
  let modeSkippedRows = [];
  let skippedExistingRowsCount = 0;
  let skippedMissingRowsCount = 0;
  if (importMode === 'add-missing') {
    masterRows = validation.acceptedRows.filter((row) => !existingSet.has(row.mapped.normalizedPartNumber));
    modeSkippedRows = validation.acceptedRows
      .filter((row) => existingSet.has(row.mapped.normalizedPartNumber))
      .map((row) => ({ ...row, status: 'SKIPPED', reason: 'Part already exists in part master' }));
    skippedExistingRowsCount = modeSkippedRows.length;
  } else if (importMode === 'price-only') {
    masterRows = validation.acceptedRows.filter((row) => existingSet.has(row.mapped.normalizedPartNumber));
    modeSkippedRows = validation.acceptedRows
      .filter((row) => !existingSet.has(row.mapped.normalizedPartNumber))
      .map((row) => ({ ...row, status: 'SKIPPED', reason: 'Part not found in master catalogue' }));
    skippedMissingRowsCount = modeSkippedRows.length;
  }
  let deletedOldRowsCount = 0;
  let deletedPriceHistoryRowsCount = 0;
  if (options.replaceExisting) {
    if (emit) {
      emit({
        stage: 'deleting-old-catalogue',
        percent: 42,
        processedRows: 0,
        totalRows: 0,
        savedRowsCount: 0,
        failedRowsCount: 0,
        message: 'Deleting old catalogue...'
      }, { force: true });
    }
    const [deleted, deletedPrices] = await Promise.all([
      MasterCatalogue.deleteMany({}),
      PartPriceHistory.deleteMany({})
    ]);
    deletedOldRowsCount = deleted.deletedCount || 0;
    deletedPriceHistoryRowsCount = deletedPrices.deletedCount || 0;
    if (emit) {
      emit({
        stage: 'deleted-old-catalogue',
        percent: 48,
        processedRows: deletedOldRowsCount,
        totalRows: deletedOldRowsCount,
        savedRowsCount: 0,
        failedRowsCount: 0,
        deletedOldRowsCount,
        deletedPriceHistoryRowsCount,
        message: `Old catalogue deleted: ${deletedOldRowsCount.toLocaleString('en-IN')} rows`
      }, { force: true });
    }
  }

  const masterRowLabel = importMode === 'price-only' ? 'MRP/DLC rows' : (importMode === 'moq-only' ? 'MOQ rows' : (importMode === 'add-missing' ? 'missing master rows' : 'master rows'));
  if (emit) {
    emit({
      stage: 'writing-master',
      percent: 52,
      processedRows: 0,
      totalRows: masterRows.length,
      savedRowsCount: 0,
      failedRowsCount: 0,
      skippedExistingRowsCount,
      skippedMissingRowsCount,
      modeSkippedRowsCount: modeSkippedRows.length,
      importMode,
      message: `Saving ${masterRows.length.toLocaleString('en-IN')} ${masterRowLabel}...`
    }, { force: true });
  }

  const masterResult = await writeRowsInChunks(MasterCatalogue, masterRows, (row) => {
    if (importMode === 'price-only') {
      return {
        updateOne: {
          filter: { normalizedPartNumber: row.mapped.normalizedPartNumber },
          update: {
            $set: {
              mrp: row.mapped.mrp,
              dlc: row.mapped.dlc,
              sourceFileName: row.mapped.sourceFileName,
              uploadedAt: row.mapped.uploadedAt
            }
          },
          upsert: false
        }
      };
    }
    if (importMode === 'moq-only') {
      return {
        updateOne: {
          filter: { normalizedPartNumber: row.mapped.normalizedPartNumber },
          update: { $set: { moq: row.mapped.moq, sourceFileName: row.mapped.sourceFileName, uploadedAt: row.mapped.uploadedAt } },
          upsert: false
        }
      };
    }
    // MOQ is fixed once a Part Master record exists. New records retain the
    // imported value, while ordinary catalogue edits cannot overwrite it.
    const { moq, ...updateWithoutMoq } = row.mapped;
    return {
      updateOne: {
        filter: { normalizedPartNumber: row.mapped.normalizedPartNumber },
        update: { $set: updateWithoutMoq, $setOnInsert: { moq } },
        upsert: true
      }
    };
  }, {
    onProgress: options.onProgress,
    stage: 'writing-master',
    label: masterRowLabel,
    progressStart: 52,
    progressSpan: 28,
    startMessage: `Saving ${masterRows.length.toLocaleString('en-IN')} ${masterRowLabel}...`,
    completeMessage: importMode === 'price-only' ? 'MRP/DLC rows saved' : (importMode === 'moq-only' ? 'MOQ rows saved' : 'Master rows saved')
  });
  const successfulPartSet = new Set(masterResult.successfulRows.map((row) => row.mapped.normalizedPartNumber));
  const existingPriceByPart = new Map(existingPriceRows.map((row) => [
    normalizePartNumber(row.normalizedPartNumber || row.partNumber), row
  ]));
  const priceTimestamp = new Date();
  const successfulPriceRows = importMode === 'moq-only' ? [] : masterResult.successfulRows.filter((row) => {
    const prior = existingPriceByPart.get(row.mapped.normalizedPartNumber);
    return !prior || Number(prior.mrp || 0) !== Number(row.mapped.mrp || 0) || Number(prior.dlc || 0) !== Number(row.mapped.dlc || 0);
  });
  const currentHistoryRows = successfulPriceRows.length
    ? await PartPriceHistory.find({ normalizedPartNumber: { $in: successfulPriceRows.map((row) => row.mapped.normalizedPartNumber) }, isCurrentPrice: true }).lean()
    : [];
  const changedPriceSet = new Set(successfulPriceRows.map((row) => row.mapped.normalizedPartNumber));
  const historyCloseResult = currentHistoryRows.length
    ? await writeRowsInChunks(PartPriceHistory, currentHistoryRows.filter((row) => changedPriceSet.has(normalizePartNumber(row.normalizedPartNumber || row.partNumber))), (row) => ({
      updateOne: {
        filter: { _id: row._id },
        update: { $set: { effectiveTo: new Date(priceTimestamp.getTime() - 1), isCurrentPrice: false } },
        upsert: false
      }
    }), {
      onProgress: options.onProgress,
      stage: 'closing-price-history',
      label: 'prior price periods',
      progressStart: 81,
      progressSpan: 1,
      startMessage: 'Closing prior price periods...',
      completeMessage: 'Prior price periods preserved'
    })
    : { successfulRows: [], failedRows: [] };
  const priceRows = successfulPriceRows.map((row) => ({
    ...row,
    price: {
      partNumber: row.mapped.partNumber,
      normalizedPartNumber: row.mapped.normalizedPartNumber,
      mrp: row.mapped.mrp,
      dlc: row.mapped.dlc,
      effectiveFrom: priceTimestamp,
      effectiveTo: null,
      isCurrentPrice: true,
      sourceFileName,
      uploadedAt: row.mapped.uploadedAt
    }
  }));
  if (emit) {
    emit({
      stage: 'writing-price-history',
      percent: 82,
      processedRows: 0,
      totalRows: priceRows.length,
      savedRowsCount: 0,
      failedRowsCount: 0,
      message: `Saving ${priceRows.length.toLocaleString('en-IN')} price history rows...`
    }, { force: true });
  }

  const priceResult = await writeRowsInChunks(PartPriceHistory, priceRows, (row) => ({
    updateOne: {
      filter: { normalizedPartNumber: row.price.normalizedPartNumber, effectiveFrom: priceTimestamp },
      update: { $set: row.price },
      upsert: true
    }
  }), {
    onProgress: options.onProgress,
    stage: 'writing-price-history',
    label: 'price history rows',
    progressStart: 82,
    progressSpan: 10,
    startMessage: `Saving ${priceRows.length.toLocaleString('en-IN')} price history rows...`,
    completeMessage: 'Price history saved'
  });
  if (emit) {
    emit({
      stage: 'finalizing',
      percent: 95,
      processedRows: validation.rows.length,
      totalRows: validation.rows.length,
      savedRowsCount: masterResult.successfulRows.length,
      failedRowsCount: masterResult.failedRows.length + priceResult.failedRows.length,
      message: 'Finalizing upload summary...'
    }, { force: true });
  }
  const currentMasterRecordCount = await MasterCatalogue.countDocuments({});
  const summary = summaryFrom(
    validation,
    masterResult.successfulRows,
    masterResult.failedRows,
    existingSet,
    priceResult.successfulRows.filter((row) => successfulPartSet.has(row.mapped.normalizedPartNumber)).length,
    priceResult.failedRows.length + historyCloseResult.failedRows.length,
    currentMasterRecordCount,
    modeSkippedRows
  );
  const nonImportedRows = summary.nonImportedRows;
  summary.uploadRowResults = uploadRowResults(
    validation,
    masterResult.successfulRows,
    masterResult.failedRows.concat(priceResult.failedRows, historyCloseResult.failedRows),
    modeSkippedRows,
    existingPriceRows,
    importMode
  );
  summary.failureDownloadId = await createFailedRowsWorkbook(validation, summary.nonImportedRows);
  delete summary.nonImportedRows;
  summary.importMode = importMode;
  summary.modeSkippedRowsCount = modeSkippedRows.length;
  summary.skippedExistingRowsCount = skippedExistingRowsCount;
  summary.skippedMissingRowsCount = skippedMissingRowsCount;
  summary.deletedOldRowsCount = deletedOldRowsCount;
  summary.deletedPriceHistoryRowsCount = deletedPriceHistoryRowsCount;
  if (emit) {
    emit({
      stage: 'completed',
      percent: 100,
      processedRows: validation.rows.length,
      totalRows: validation.rows.length,
      savedRowsCount: summary.savedRowsCount,
      failedRowsCount: summary.failedRowsCount,
      modeSkippedRowsCount: summary.modeSkippedRowsCount,
      skippedExistingRowsCount,
      skippedMissingRowsCount,
      deletedOldRowsCount,
      deletedPriceHistoryRowsCount,
      importMode,
      message: 'Upload completed'
    }, { force: true });
  }
  await appendUploadLog({
    event: 'catalogue-upload-complete',
    sourceFileName,
    sourceSheetName: validation.sourceSheetName,
    ...summary,
    protectedPriceFieldsCount,
    failureReasons: summary.failureReasons,
    skippedReasons: summary.skippedReasons,
    priceHistoryFailureReasons: failureReasonCounts(priceResult.failedRows.map(({ row, reason }) => ({ ...row, reason })))
  });
  summary.protectedPriceFieldsCount = protectedPriceFieldsCount;
  return summary;
}

module.exports = {
  BULK_CHUNK_SIZE,
  CATALOGUE_COLUMNS,
  CATALOGUE_OPTIONAL_COLUMNS,
  CATALOGUE_FIELD_DEFINITIONS,
  CATALOGUE_TEMPLATE_COLUMNS,
  MAX_UPLOAD_BYTES,
  appendUploadLog,
  cleanupFailureFiles,
  catalogueFieldReference,
  createCatalogueTemplateWorkbook,
  failureFilePath,
  importCatalogue,
  purgeFailureFiles,
  summaryFrom,
  uploadRowResults,
  parseCatalogueUpload,
  preserveVerifiedPrices,
  validateCatalogueRows
};
