const test = require('node:test');
const assert = require('node:assert/strict');
const { firstNonBlankValue } = require('../utils/binTransfer');
const filterBins = require('../public/js/bin-transfer-search');

test('bin transfer identity lookup skips blank markers and uses the real part number', () => {
  assert.equal(firstNonBlankValue({ normalizedPartNumber: 'N/A', partNumber: '-', part: '20K211S' },
    ['normalizedPartNumber', 'partNumber', 'part']), '20K211S');
  assert.equal(firstNonBlankValue({ normalizedPartNumber: 'UNDEFINED', partNumber: 'NULL' },
    ['normalizedPartNumber', 'partNumber']), '');
});

test('bin searches trim and ignore case, prefer exact codes, and sort partial results naturally', () => {
  const bins = ['A11', 'A2', 'A34', 'A340', 'B23'];
  assert.deepEqual(filterBins(bins, ' A34 '), ['A34']);
  assert.deepEqual(filterBins(bins, 'b23'), ['B23']);
  assert.deepEqual(filterBins(bins, 'A'), ['A2', 'A11', 'A34', 'A340']);
  assert.deepEqual(filterBins(bins, 'missing'), []);
});

test('bin search returns only the exact dealer bin from a large list', () => {
  const bins = Array.from({ length: 3000 }, (_, index) => `A${index + 1}`);
  bins.push('B23');
  assert.deepEqual(filterBins(bins, ' A34 '), ['A34']);
});
