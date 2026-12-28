const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const AccessControlService = require('../services/AccessControlService');
const masterValidation = require('../utils/masterValidation');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('quotation and standalone Validator modules are absent from navigation, UI, APIs, and permissions', () => {
  const html = read('public/Daksh.html');
  const legacyHtml = read('public/dashboard.html');
  const ui = read('public/ui.js');
  const server = read('server.js');
  const masterRoutes = read('routes/master.js');
  const access = read('services/AccessControlService.js');

  assert.doesNotMatch(html, /Quotation Management|id="quotations"|id="validator"|validatorMapModal/);
  assert.doesNotMatch(legacyHtml, /data-view="verifyView"|id="verifyView"/);
  assert.doesNotMatch(ui, /loadMasterScanValidator|loadQuotationWorkspace|\/api\/quotations|\/api\/master\/scan-validator/);
  assert.doesNotMatch(server, /routes\/quotations/);
  assert.doesNotMatch(masterRoutes, /scan-validator/);
  assert.equal(AccessControlService.RESOURCES.some(({ id }) => /^tab:(?:quotations|validator)$/.test(id)), false);
  assert.equal(AccessControlService.FUNCTIONS.some(({ id }) => /quotation|validator/i.test(id)), false);
  assert.doesNotMatch(access, /quotation-create|validator-operation/);
});

test('internal part and scan validation remains available to inventory workflows', () => {
  assert.equal(typeof masterValidation.validatePartAgainstMaster, 'function');
  assert.equal(typeof masterValidation.rejectNotInMasterScan, 'function');

  const inventoryRoutes = read('routes/inventory.js');
  const syncRoutes = read('routes/sync.js');
  const binRoutes = read('routes/binTransfer.js');
  const moq = read('utils/partMoq.js');

  assert.match(inventoryRoutes, /validatePartAgainstMaster/);
  assert.match(syncRoutes, /validatePartAgainstMaster|rejectNotInMasterScan/);
  assert.match(inventoryRoutes, /validateBin|binLocation/);
  assert.match(binRoutes, /bin/i);
  assert.match(moq, /defaultQuantityFromMoq/);
});
