const test = require('node:test');
const assert = require('node:assert/strict');
const control = require('../services/AccessControlService');

test('Super Admin has immutable full access', () => {
  const permissions = control.effectivePermissions({}, { id: 'sa', role: 'super_admin' }, 'tab:accessControl');
  assert.equal(permissions.show, true);
  assert.equal(permissions.delete, true);
});

test('Part Master price and export stay Super Admin only', () => {
  const permissions = control.effectivePermissions({ roles: { admin: { 'part-master': { export: true, price: true } } } }, { id: 'admin', role: 'admin' }, 'part-master');
  assert.equal(permissions.view, true);
  assert.equal(permissions.export, false);
  assert.equal(permissions.price, false);
});

test('Admin Part Master changes require an explicit permission grant', () => {
  const admin = { id: 'admin-1', role: 'admin' };
  const defaults = control.effectivePermissions({}, admin, 'function:part-master');
  assert.equal(defaults.create, false);
  assert.equal(defaults.edit, false);
  assert.equal(defaults.view, true);
  const granted = control.effectivePermissions({ roles: { admin: { 'function:part-master': { edit: true } } } }, admin, 'function:part-master');
  assert.equal(granted.edit, true);
  assert.equal(granted.create, false);
});

test('individual override takes precedence over role default', () => {
  const policy = { roles: { audit_user: { 'report:bin-wise-stock': { show: true, view: true } } }, users: { u1: { 'report:bin-wise-stock': { show: false, view: false } } } };
  assert.equal(control.effectivePermissions(policy, { id: 'u1', role: 'audit_user' }, 'report:bin-wise-stock').view, false);
});

test('report export request maps to a report export permission', () => {
  const result = control.requestRequirement({ baseUrl: '/api/reports', path: '/bin-wise-stock', method: 'GET', query: { format: 'excel' } });
  assert.deepEqual(result, { resourceId: 'report:bin-wise-stock', action: 'export' });
});

test('new-part report has separate view, export, print and verification permissions', () => {
  const user = { id: 'admin-1', role: 'admin' };
  const policy = { roles: { admin: { 'report:new-part-identification': { show: true, view: true } } } };
  const permissions = control.effectivePermissions(policy, user, 'report:new-part-identification');
  assert.equal(permissions.view, true);
  assert.equal(permissions.export, false);
  assert.equal(permissions.print, false);
  assert.equal(permissions.approve, false);
  for (const [method, format, action] of [['GET', '', 'view'], ['GET', 'excel', 'export'], ['GET', 'pdf', 'print'], ['POST', '', 'approve']]) {
    assert.deepEqual(control.requestRequirement({ baseUrl: '/api/reports', path: '/new-part-identification/verify', method, query: { format } }),
      { resourceId: 'report:new-part-identification', action });
  }
});

test('audit pack access requires its explicit export permission', () => {
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/reports', path: '/download-complete-audit-pack', method: 'POST', query: {} }), { resourceId: 'report:download-complete-audit-pack', action: 'export' });
});

test('audit report role baseline remains usable while explicit action grants restrict access', () => {
  const user = { id: 'yash', role: 'audit_user' };
  const key = 'report:bin-wise-stock';
  assert.equal(control.effectivePermissions({}, user, key).view, true);
  const policy = { roles: { audit_user: { [key]: { show: true, view: true, export: false, print: false } } } };
  const permissions = control.effectivePermissions(policy, user, key);
  assert.equal(permissions.view, true);
  assert.equal(permissions.export, false);
  assert.equal(permissions.print, false);
});

test('Audit Users can read scan history while scan writes keep separate grants', () => {
  const user = { id: 'yash', role: 'audit_user' };
  const permissions = control.effectivePermissions({}, user, 'function:scan-history');
  assert.equal(permissions.show, true);
  assert.equal(permissions.view, true);
  assert.equal(permissions.delete, false);
  assert.equal(permissions.export, false);
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/scans', path: '/history', method: 'GET', query: {} }),
    { resourceId: 'function:scan-history', action: 'view' });
});

test('bin label preview is read access and printing requires print access', () => {
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/bin-transfer', path: '/labels/preview', method: 'POST', query: {} }), { resourceId: 'function:bin-label-print', action: 'view' });
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/bin-transfer', path: '/labels/log', method: 'POST', query: {} }), { resourceId: 'function:bin-label-print', action: 'print' });
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/bin-transfer', path: '/labels/logs', method: 'GET', query: { format: 'excel' } }), { resourceId: 'function:bin-label-print', action: 'export' });
});

test('reconciliation report reads use Final Summary permission', () => {
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/reconciliation', path: '/report', method: 'GET', query: {} }), { resourceId: 'function:recon-final-summary', action: 'view' });
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/reconciliation', path: '/report', method: 'GET', query: { format: 'excel' } }), { resourceId: 'function:recon-final-summary', action: 'export' });
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/reconciliation', path: '/stock-preview', method: 'GET', query: {} }), { resourceId: 'function:recon-excel-upload', action: 'view' });
});

test('dealer stock Import grant opens the upload workflow and its template', () => {
  const policy = { roles: { admin: {
    'tab:reconciliation': { show: true, view: true },
    'function:recon-excel-upload': { import: true }
  } } };
  const access = control.effectivePermissions(policy, { id: 'admin-1', role: 'admin' }, 'function:recon-excel-upload');
  assert.equal(access.import, true);
  assert.equal(access.show, true);
  assert.equal(access.view, true);
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/reconciliation', path: '/dealer-stock-template', method: 'GET', query: {} }), { resourceId: 'function:recon-excel-upload', action: 'view' });
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/reconciliation', path: '/upload-stock', method: 'POST', query: {} }), { resourceId: 'function:recon-excel-upload', action: 'import' });
});

test('an unselected report is denied to Admin and maps to its protected API', () => {
  const policy = { roles: { admin: { 'report:bin-wise-stock': { show: true, view: true } } } };
  const permissions = control.effectivePermissions(policy, { id: 'admin-1', role: 'admin' }, 'report:raw-upi');
  assert.equal(permissions.show, false);
  assert.equal(permissions.view, false);
  assert.deepEqual(
    control.requestRequirement({ baseUrl: '/api/reports', path: '/raw-upi', method: 'GET', query: {} }),
    { resourceId: 'report:raw-upi', action: 'view' }
  );
});

test('Admin navigation remains available without overrides during effective-access refresh', () => {
  const admin = control.effectivePermissions({}, { id: 'admin-1', role: 'admin' }, 'tab:master');
  assert.equal(admin.show, true);
  assert.equal(admin.view, true);
});

test('explicit Admin tab denials remain authoritative after effective-access refresh', () => {
  const roleDenied = control.effectivePermissions({ roles: { admin: { 'tab:master': { show: false, view: false } } } }, { id: 'admin-1', role: 'admin' }, 'tab:master');
  const userDenied = control.effectivePermissions({ users: { 'admin-1': { 'tab:master': { show: false, view: false } } } }, { id: 'admin-1', role: 'admin' }, 'tab:master');
  assert.equal(roleDenied.show, false);
  assert.equal(roleDenied.view, false);
  assert.equal(userDenied.show, false);
  assert.equal(userDenied.view, false);
});

test('Admin, Audit User, Mobile User and unknown roles never receive Access Control', () => {
  ['admin', 'audit_user', 'mobile_user', 'other'].forEach((role) => {
    const permissions = control.effectivePermissions({}, { id: role, role }, 'tab:accessControl');
    assert.equal(permissions.show, false, role);
    assert.equal(permissions.view, false, role);
  });
});

test('regular, local, Excel and barcode scan operations receive distinct stable keys', () => {
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/local-parts', path: '/', method: 'POST', query: {} }), { resourceId: 'function:scan-local-part', action: 'create' });
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/excel-stock-upload', path: '/upload', method: 'POST', query: {} }), { resourceId: 'function:scan-excel-upload', action: 'import' });
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/inventory', path: '/history/export', method: 'GET', query: {} }), { resourceId: 'function:scan-history', action: 'export' });
});

test('mobile bin selection uses scan access while bin creation requires its own permission', () => {
  const user = { id: 'mobile-1', role: 'mobile_user' };
  const policy = { roles: { mobile_user: {
    'tab:scan': { show: true, view: true },
    'function:scan-barcode': { show: true, view: true, create: true },
    'function:scan-regular-part': { create: true }
  } } };
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/scans', path: '/validate-bin', method: 'GET', query: { dealerCode: 'D1', binLocation: 'A01' } }),
    { resourceId: 'function:scan-barcode', action: 'view' });
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/scans', path: '/validate-bin', method: 'GET', query: { source: 'manual' } }),
    { resourceId: 'function:scan-manual-entry', action: 'view' });
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/scans', path: '/set-bin', method: 'POST', query: {} }),
    { resourceId: 'function:scan-barcode', action: 'view' });
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/scans', path: '/resolve-bin', method: 'POST', query: {}, body: { source: 'scanner' } }),
    { resourceId: 'function:scan-barcode', action: 'view' });
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/scans', path: '/resolve-bin', method: 'POST', query: {}, body: { source: 'manual' } }),
    { resourceId: 'function:scan-manual-entry', action: 'view' });
  assert.deepEqual(control.requestRequirement({ baseUrl: '/api/scans', path: '/create-bin', method: 'POST', query: {} }),
    { resourceId: 'function:scan-bin-create', action: 'create' });
  assert.equal(control.effectivePermissions(policy, user, 'function:scan-barcode').view, true);
  assert.equal(control.effectivePermissions(policy, user, 'function:scan-bin-create').create, false);
  assert.equal(control.RESOURCES.some(resource => resource.id === 'function:scan-bin-create' && resource.actions.includes('create')), true);
});

test('audit count operations use the existing barcode and manual-scan permissions', () => {
  assert.deepEqual(control.requestRequirement({
    baseUrl: '/api/scans', path: '/audit-count', method: 'POST', query: {}, body: { captureMode: 'UNIT' }
  }), { resourceId: 'function:scan-barcode', action: 'create' });
  assert.deepEqual(control.requestRequirement({
    baseUrl: '/api/scans', path: '/audit-count', method: 'POST', query: {}, body: { captureMode: 'SNAPSHOT' }
  }), { resourceId: 'function:scan-save-manual', action: 'create' });
});

test('individual bin-creation override is enforced over the mobile role default', () => {
  const user = { id: 'mobile-2', role: 'mobile_user' };
  const policy = {
    roles: { mobile_user: { 'function:scan-bin-create': { create: true } } },
    users: { 'mobile-2': { 'function:scan-bin-create': { create: false } } }
  };
  assert.equal(control.effectivePermissions(policy, user, 'function:scan-bin-create').create, false);
  policy.users['mobile-2']['function:scan-bin-create'].create = true;
  assert.equal(control.effectivePermissions(policy, user, 'function:scan-bin-create').create, true);
});

test('function access requires both its own permission and its parent module', () => {
  const user = { id: 'a1', role: 'audit_user' };
  const policy = { roles: { audit_user: { 'function:scan-local-part': { create: true } } } };
  assert.equal(control.effectivePermissions(policy, user, 'function:scan-local-part').create, true);
  assert.equal(control.effectivePermissions(policy, user, 'tab:scan').view, false);
});
