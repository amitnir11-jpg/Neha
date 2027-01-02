const test = require('node:test');
const assert = require('node:assert/strict');
const { summaryFrom, uploadRowResults } = require('../utils/catalogueUpload');

test('Part Master upload results reconcile inserted and existing skipped rows without failed status', () => {
  const rows = Array.from({ length: 866 }, (_, index) => ({
    rowNumber: index + 2,
    values: { partNumber: `PART${index + 1}`, partDescription: `Part ${index + 1}`, productCategory: 'PARTS', mrp: 100, dlc: 80, moq: 1 }
  }));
  const successfulRows = rows.slice(0, 204).map((row) => ({ ...row, mapped: { ...row.values, normalizedPartNumber: row.values.partNumber } }));
  const modeSkippedRows = rows.slice(204).map((row) => ({
    ...row,
    mapped: { ...row.values, normalizedPartNumber: row.values.partNumber },
    status: 'SKIPPED',
    reason: 'Part already exists in part master'
  }));
  const existingRows = modeSkippedRows.map((row) => ({
    normalizedPartNumber: row.mapped.normalizedPartNumber, partNumber: row.mapped.partNumber,
    mrp: 100, dlc: 80, moq: 1, partDescription: row.mapped.partDescription, productCategory: 'PARTS'
  }));
  const result = uploadRowResults({ rows, failedRows: [], skippedRows: [], duplicateRows: [] }, successfulRows, [], modeSkippedRows, existingRows, 'add-missing');
  const counts = result.reduce((summary, row) => ({ ...summary, [row.status]: summary[row.status] + 1 }), { INSERTED: 0, UPDATED: 0, SKIPPED: 0, FAILED: 0, DUPLICATE: 0 });
  assert.equal(result.length, 866);
  assert.deepEqual(counts, { INSERTED: 204, UPDATED: 0, SKIPPED: 662, FAILED: 0, DUPLICATE: 0 });
  assert.equal(result[204].reason, 'Part already exists in part master');
  assert.equal(result[204].existingValues.dlc, 80);
  const summary = summaryFrom({ rows, failedRows: [], skippedRows: [], duplicateRows: [] }, successfulRows, [], new Set(), 204, 0, 62360, modeSkippedRows);
  assert.deepEqual([summary.insertedRowsCount, summary.skippedRowsCount, summary.failedRowsCount, summary.accountedRowsCount, summary.accountingGapCount, summary.rowCountMismatch], [204, 662, 0, 866, 0, false]);
});

test('Part Master upload rows identify invalid and duplicate records with exact source row', () => {
  const result = uploadRowResults({
    rows: [
      { rowNumber: 2, values: { partNumber: '', partDescription: '' } },
      { rowNumber: 3, values: { partNumber: 'DUP', partDescription: 'Duplicate', mrp: 4, dlc: 2 } }
    ],
    failedRows: [{ rowNumber: 2, values: { partNumber: '', partDescription: '' }, reason: 'Missing Part Number' }],
    skippedRows: [],
    duplicateRows: [{ rowNumber: 3, values: { partNumber: 'DUP', partDescription: 'Duplicate', mrp: 4, dlc: 2 }, reason: 'Duplicate conflict', duplicateOfRowNumber: 1 }]
  }, [], [], [], [], 'add-missing');
  assert.deepEqual(result.map((row) => [row.excelRowNumber, row.status, row.reason]), [
    [2, 'FAILED', 'Missing Part Number'], [3, 'DUPLICATE', 'Duplicate conflict']
  ]);
});

test('Part Master manual upsert marks existing prices updated and new parts inserted', () => {
  const rows = [
    { rowNumber: 2, mapped: { partNumber: 'EXISTING', normalizedPartNumber: 'EXISTING', partDescription: 'Existing', mrp: 200, dlc: 150 } },
    { rowNumber: 3, mapped: { partNumber: 'NEW', normalizedPartNumber: 'NEW', partDescription: 'New', mrp: 100, dlc: 75 } }
  ];
  const result = uploadRowResults({ rows, failedRows: [], skippedRows: [], duplicateRows: [] }, rows, [], [], [
    { partNumber: 'EXISTING', normalizedPartNumber: 'EXISTING', mrp: 180, dlc: 130, partDescription: 'Existing' }
  ], 'upsert');
  assert.deepEqual(result.map((row) => row.status), ['UPDATED', 'INSERTED']);
  assert.deepEqual([result[0].existingValues.mrp, result[0].existingValues.dlc], [180, 130]);
});
