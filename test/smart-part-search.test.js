const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { searchOptions, candidateQuery, recordsQuery, partSuggestions } = require('../services/PartSuggestionService');

test('search input is bounded and result limit never exceeds ten', () => {
  assert.deepEqual(searchOptions({ q: ' 20k ', limit: 1000 }), { q: '20K', limit: 10 });
  assert.equal(searchOptions({ q: 'a'.repeat(1000), limit: 'nan' }).q.length, 120);
  assert.equal(searchOptions({ limit: -5 }).limit, 1);
  assert.equal(searchOptions({ limit: 'nan' }).limit, 10);
});

test('SQL uses bounded indexed lookup and binds query/dealer/limit values', () => {
  const malicious = "20K%' OR 1=1 --";
  const query = candidateQuery('MASTER_PART', 'prefix', malicious, 'D1', 10, ['DONE']);
  assert.ok(!query.text.includes(malicious));
  assert.ok(query.values.includes("20K\\%' OR 1=1 --%"));
  assert.ok(query.values.includes('D1'));
  assert.match(query.text, /LIMIT \$/);
  assert.match(query.text, /"dealerCode" IS NULL/);
  assert.match(query.text, /NOT IN/);
  assert.throws(() => candidateQuery('INVENTORY', 'exact', '20K', '', 10));
  const details = recordsQuery('MASTER_PART', ['20K'], 'D1');
  assert.match(details.text, /position <= 25/);
  assert.match(details.text, /row_number/);
});

test('exact, prefix and partial results are deduplicated and use one master-price resolver', async () => {
  const seen = [];
  const client = { $queryRaw: async query => {
    seen.push(query);
    if (query.text.startsWith('SELECT data')) {
      return ['20K', '20K211', 'X20K'].map(partNumber => ({ partNumber, normalizedPartNumber: partNumber,
        data: { partDescription: 'Shared test detail', mrp: 770, dlc: 600 } }));
    }
    if (query.values.includes('20K%')) return [{ partNumber: '20K211' }];
    if (query.values.includes('%20K%')) return [{ partNumber: 'X20K' }];
    return [{ partNumber: '20K' }];
  } };
  const parts = await partSuggestions({ q: '20k', limit: 10 }, 'D1', client);
  assert.deepEqual(parts.map(part => part.partNumber), ['20K', '20K211', 'X20K']);
  assert.ok(parts.every(part => part.mrp === 770 && part.dlc === 600 && part.partDescription === 'SHARED TEST DETAIL'));
  assert.ok(parts.every(part => !('data' in part) && !('sourceRecord' in part)));
  assert.equal(seen.length, 8);
});

test('empty queries access no database and full exact/prefix results skip partial work', async () => {
  const client = { $queryRaw: () => assert.fail('No database work for an empty query') };
  assert.deepEqual(await partSuggestions({ q: ' ' }, 'D1', client), []);
  let candidates = 0;
  const fullClient = { $queryRaw: async query => {
    if (query.text.startsWith('SELECT data')) return [{ partNumber: '20K', data: { mrp: 1 } }];
    candidates++; return [{ partNumber: '20K' }];
  } };
  await partSuggestions({ q: '20K', limit: 1 }, 'D1', fullClient);
  assert.equal(candidates, 2);
});

test('web, mobile web and Android all call canonical suggestions with no stock selection writes', () => {
  for (const file of ['public/ui.js', 'public/scan.js', 'public/js/app.js', 'mobile_scanner_app/lib/services/api_client.dart']) {
    const source = fs.readFileSync(file, 'utf8');
    assert.match(source, /\/api\/parts\/suggestions\?/);
  }
  const component = fs.readFileSync('public/js/smart-part-search.js', 'utf8');
  assert.match(component, /Number\(options\.debounceMs\) \|\| 180/);
  assert.match(component, /Math\.min\(5, Number\(options\.maxResults\) \|\| 5\)/);
  assert.match(component, /version !== sequence/);
  assert.match(component, /displayedScope !== scope/);
  assert.match(component, /button.type = 'button'/);
  assert.ok(!component.includes('requestSubmit'));
  const styles = fs.readFileSync('public/smart-part-search.css', 'utf8');
  assert.match(styles, /min-height: 64px/);
  assert.match(styles, /overflow-wrap: anywhere/);
  assert.match(styles, /overflow-x: hidden/);
  const scan = fs.readFileSync('public/scan.js', 'utf8');
  assert.match(scan, /widthMode: 'panel'/);
  const ui = fs.readFileSync('public/ui.js', 'utf8');
  assert.match(ui, /widthMode: input\.id === 'barcodePartNumber' \? 'wide' : 'input'/);
  assert.match(ui, /maxWidth: input\.id === 'barcodePartNumber' \? 344 : 560/);
  assert.match(styles, /\.smart-part-menu \.smart-part-option/);
  const auth = fs.readFileSync('routes/auth.js', 'utf8');
  const scoped = auth.slice(auth.indexOf('function isDealerScopedRequest('), auth.indexOf('async function validateUserDealerAccess('));
  assert.ok(scoped.includes("'/api/parts'"));
});

test('regular manual entry fetches MOQ without overwriting a same-part manual quantity', () => {
  const html = fs.readFileSync('public/Daksh.html', 'utf8');
  const ui = fs.readFileSync('public/ui.js', 'utf8');
  assert.match(html, /name="moq" id="barcodePartMoq"[^>]*readonly/);
  assert.match(html, /name="qty" type="number" min="1" step="1"/);
  assert.match(ui, /function scheduleBarcodeManualMoqLookup\(\)/);
  assert.match(ui, /if \(form\.dataset\.manualQuantityPart !== partNumber\) form\.elements\.qty\.value = String\(moq\)/);
  assert.match(ui, /requestId !== state\.barcodeManualMoqLookupRequestId/);
  assert.match(ui, /positive whole-number quantity/);
});

test('MOQ is locked in the application while manual part entry stays readable', () => {
  const html = fs.readFileSync('public/Daksh.html', 'utf8');
  const css = fs.readFileSync('public/barcode-workspace.css', 'utf8');
  const ui = fs.readFileSync('public/ui.js', 'utf8');
  const route = fs.readFileSync('routes/masterCatalogue.js', 'utf8');
  assert.match(html, /name="moq" id="barcodePartMoq"[^>]*readonly[^>]*aria-readonly="true"/);
  assert.match(html, /name="moq" type="number"[^>]*readonly[^>]*MOQ is locked/);
  assert.doesNotMatch(html, /id="updateCatalogueMoqBtn"/);
  assert.match(route, /MOQ is locked and cannot be changed from the application/);
  assert.match(css, /grid-template-columns: minmax\(280px, 2\.3fr\).*minmax\(118px, \.82fr\)/);
  assert.match(css, /has-long-part-number/);
  assert.match(ui, /function updateBarcodeManualPartWidth/);
});

test('scan edit reason checklist keeps a single selected reason and preserves the save field', () => {
  const html = fs.readFileSync('public/Daksh.html', 'utf8');
  const editForm = html.slice(html.indexOf('id="scanEditForm"'), html.indexOf('id="smartBinSuggestionModal"'));
  assert.match(editForm, /name="reason" type="hidden"/);
  assert.match(editForm, /id="scanEditReasonList"/);
  assert.match(editForm, /value="Wrong bin"/);
  assert.match(editForm, /value="Count correction"/);
  const ui = fs.readFileSync('public/ui.js', 'utf8');
  assert.match(ui, /function setScanEditReason\(form, reason = ''\)/);
  assert.match(ui, /setScanEditReason\(\$\('#scanEditForm'\), reason\)/);
  const css = fs.readFileSync('public/scan-edit-checkboxes.css', 'utf8');
  assert.match(css, /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(css, /scan-edit-reason-option/);
  assert.match(css, /max-width: 680px/);
});
