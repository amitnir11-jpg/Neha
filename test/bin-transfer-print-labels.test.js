const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');

const html = fs.readFileSync('public/Daksh.html', 'utf8');
const ui = fs.readFileSync('public/ui.js', 'utf8');
const route = fs.readFileSync('routes/qr.js', 'utf8');

test('Print Labels is integrated into Bin Transfer without a duplicate QR navigation view', () => {
  assert.match(html, /data-bin-operation="binLabelPrintTab">[^<]*Generate Labels/);
  assert.doesNotMatch(html, /data-view="qr"/);
  assert.doesNotMatch(html, /<section id="qr"/);
  assert.match(ui, /const requestedLegacyQr = viewId === 'qr';/);
  assert.match(ui, /setBinWorkspaceMode\('binLabelPrintTab'/);
});

test('Print Labels retains all four flows, both output modes, advanced settings and PDF action', () => {
  for (const mode of ['single', 'bulk', 'bin-part', 'bin-auto-parts']) assert.match(html, new RegExp(`value="${mode}"`));
  assert.match(html, /value="plain">Bin \+ Part Text Label/);
  assert.match(html, /value="part-bin-qr">QR \+ Bin \+ Part Number/);
  assert.match(html, /id="plainBinAdvancedSettings"/);
  assert.match(html, /id="plainBinRangeBtn"/);
  assert.match(html, /Generate &amp; Download PDF/);
  assert.doesNotMatch(html, /id="plainBinLocation"/);
  assert.match(ui, /plain-bin-chip-remove/);
  assert.match(ui, /targetBins\.forEach\(\(binLocation\) => addItem\(\{ binLocation, dealerCode, partNumbers: \[\] \}\)\)/);
});

test('Preview uses the PDF endpoint payload and accepts server-generated QR images', () => {
  assert.match(ui, /api\('\/api\/qr\/bin-location-label-pdf', \{ method: 'POST', body: \{ items, format: 'json'/);
  assert.match(ui, /Preview uses the same label data as the PDF/);
  assert.match(route, /if \(format === 'json'\) return res\.json\(\{ success: true, outputMode: 'part-bin-qr', items: await attachQrImages/);
  assert.match(route, /if \(format === 'json'\) return res\.json\(\{ success: true, outputMode: 'plain', items, settings: plainBinLabelSettings/);
});

test('A selected bin with no available parts remains selectable and gets a bin-only QR preview/PDF', () => {
  assert.doesNotMatch(route, /if \(!parts\.length\) continue;/);
  assert.match(route, /const binOnlyFallback = labels\.length === 0 && items\.some\(item => item\.includeAvailableParts\)/);
  assert.match(route, /const labelType = binOnlyFallback \? 'bin' : 'part'/);
  assert.match(ui, /data\.binOnlyFallback/);
  assert.match(ui, /if \(first\.binOnly\)/);
});
