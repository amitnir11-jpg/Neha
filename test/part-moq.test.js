const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { defaultQuantityFromMoq } = require('../utils/partMoq');

test('Part Master MOQ supplies an editable default quantity with a safe fallback', () => {
  assert.equal(defaultQuantityFromMoq(1), 1);
  assert.equal(defaultQuantityFromMoq('5'), 5);
  assert.equal(defaultQuantityFromMoq('10'), 10);
  assert.equal(defaultQuantityFromMoq(null), 1);
  assert.equal(defaultQuantityFromMoq(0), 1);
  assert.equal(defaultQuantityFromMoq('5.5'), 1);
});

test('mobile part lookup exposes the canonical MOQ default', () => {
  const mobileRoute = fs.readFileSync('routes/mobile.js', 'utf8');
  assert.match(mobileRoute, /defaultQuantity: master \? defaultQuantityFromMoq/);
  const inventoryRoute = fs.readFileSync('routes/inventory.js', 'utf8');
  assert.match(inventoryRoute, /defaultQuantityFromMoq\(decoded\.price/);
});

test('mobile web protects manual quantity and stale Part Master responses', () => {
  const html = fs.readFileSync('public/scan.html', 'utf8');
  const scan = fs.readFileSync('public/scan.js', 'utf8');
  assert.match(html, /id="manualMoq"[^>]*readonly[^>]*aria-readonly="true"/);
  assert.match(html, /id="manualSaveScanBtn"[^>]*>Save Scan/);
  assert.match(html, /id="mobileSaveLocalPartBtn"[^>]*hidden>Save Local Part/);
  assert.match(scan, /function selectManualPart\(value, \{ delay = 0 \} = \{\}\)/);
  assert.match(scan, /requestId !== state\.manualMoqLookupRequestId/);
  assert.match(scan, /state\.manualQuantityPart !== partNumber/);
  assert.match(scan, /manualQty'\)\.addEventListener\('input'/);
  assert.match(scan, /decoded\?\.quantityProvided !== true/);
  assert.match(scan, /qty: defaultQuantity/);
});

test('mobile SKU barcode saves without a separate Part Master lookup and server applies MOQ', () => {
  const scan = fs.readFileSync('public/scan.js', 'utf8');
  const decodedScanFlow = scan.slice(scan.indexOf('async function processDecodedText('), scan.indexOf('async function syncQueue('));
  assert.doesNotMatch(decodedScanFlow, /await lookupMasterFields\(/);
  assert.match(decodedScanFlow, /record\.useMasterDefaultQuantity = useMasterDefaultQuantity/);
  assert.match(scan, /useMasterDefaultQuantity: row\.useMasterDefaultQuantity === true/);

  const sync = require('../routes/sync');
  const apply = sync.applyMasterDefaultScanQuantity;
  const skuScan = { source: { useMasterDefaultQuantity: true }, barcodeIdentityKind: 'SKU', parsed: {}, quantity: 1 };
  assert.equal(apply(skuScan, { master: { moq: 5 } }), 5);
  assert.equal(skuScan.quantity, 5);
  assert.equal(apply({ ...skuScan, parsed: { quantityProvided: true }, quantity: 4 }, { master: { moq: 5 } }), 4);
  assert.equal(apply({ ...skuScan, barcodeIdentityKind: 'UNIQUE_UPI', quantity: 1 }, { master: { moq: 5 } }), 1);
  assert.equal(apply({ ...skuScan, source: {}, quantity: 2 }, { master: { moq: 5 } }), 2);
});

test('Android uses the canonical lookup default and retains barcode quantities', () => {
  const api = fs.readFileSync('mobile_scanner_app/lib/services/api_client.dart', 'utf8');
  const screen = fs.readFileSync('mobile_scanner_app/lib/screens/scanner_home_screen.dart', 'utf8');
  assert.match(api, /Future<Map<String, dynamic>> validatePart/);
  assert.match(screen, /requestId != _partLookupRequestId/);
  assert.match(screen, /_manualQuantityPart != part/);
  assert.match(screen, /parsed\['quantityProvided'\] != true/);
  assert.match(screen, /Save Scan/);
});
