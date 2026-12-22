/* Central policy stored in the existing Settings record; no second user/role store. */
const Setting = require('../models/Setting');
const ScanAuditLog = require('../models/ScanAuditLog');
const POLICY_KEY = 'access_control_policy_v1';
const ACTIONS = ['show','view','create','edit','delete','import','export','print','approve','price'];
const define = (id, name, parentId, actions, kind = 'function') => ({ id, key: id.split(':').pop(), name, parentId: parentId || null, kind, actions });
const tab = (key, name) => define(`tab:${key}`, name, null, ['show','view'], 'module');
const fn = (key, name, parent, actions) => define(`function:${key}`, name, `tab:${parent}`, actions);
const NAVIGATION = [['dashboard','Dashboard'],['scan','Scan'],['reports','Reports'],['binTransfer','Bin Transfer'],['reconciliation','Reconciliation'],['quotations','Quotation Management'],['master','Master Data'],['validator','Validator'],['qr','QR / Barcode'],['devices','Device Control'],['syncCenter','Sync Report'],['archiveRestore','Archive & Restore Center'],['accessControl','Access Control']].map(([key,name]) => tab(key,name));
// Discovered UI/API operations. Keys are deliberately stable even if labels change.
const FUNCTION_SPEC = [
 ['scan-manual-entry','Manual Entry','scan',['show','view']],['scan-regular-part','Regular Part','scan',['show','view','create','edit','delete']],['scan-local-part','Local Part','scan',['show','view','create','edit','delete','export','print']],['scan-excel-upload','Excel Stock Upload','scan',['show','view','import','approve','delete']],['scan-save-manual','Save Manual Scan','scan',['create']],['scan-barcode','Barcode / QR Scan','scan',['show','view','create']],['scan-bin-create','Create Bin from Scanner','scan',['create']],['scan-history','Recent Scan History','scan',['show','view','export','delete']],
 ['bin-source','Source Bin','binTransfer',['show','view']],['bin-destination','Destination Bin','binTransfer',['show','view']],['bin-transfer-operation','Transfer','binTransfer',['show','view','create','approve']],['bin-transfer-history','Transfer History','binTransfer',['show','view','export','print']],['bin-label-print','Print Bin Label','binTransfer',['show','view','print','export']],['bin-master-sequence','Bin Master / Sequence','binTransfer',['show','view','create','edit','delete']],
 ['recon-manual-upload','Manual Upload','reconciliation',['show','view','create','edit']],['recon-excel-upload','Upload Dealer Stock (Excel/CSV)','reconciliation',['show','view','import']],['recon-wrong-part','Wrong Part','reconciliation',['show','view','edit','delete']],['recon-duplicate-part','Duplicate Part','reconciliation',['show','view','edit','delete']],['recon-approve','Approve Reconciliation','reconciliation',['approve']],['recon-final-summary','Final Summary','reconciliation',['show','view','export','print']],
 ['part-master','Part Master','master',['show','view','create','edit','delete']],['part-master-import','Part Master Import','master',['import']],['part-master-export','Complete Part Master Export','master',['export']],['part-master-price','Protected MRP / DLC Price Edit','master',['price']],['dealer-master','Dealer Master / Audit Setup','master',['show','view','create','edit','delete']],['user-management','User Login Approval','master',['show','view','create','edit','delete','approve']],['admin-delete-manager','Admin Delete Manager','master',['show','view','delete']],['scan-modification-history','Scan Modification History','master',['show','view']],['master-backup','Backup','master',['show','view','create','export']],['master-tools','Tools','master',['show','view','create']],
 ['quotation-create','Create Quotation','quotations',['show','view','create']],['quotation-preview','Quotation Preview','quotations',['show','view','print']],['quotation-edit','Edit Quotation','quotations',['show','view','edit']],['quotation-pdf-export','Quotation PDF Export','quotations',['export','print']],['quotation-rate-settings','Rate Settings','quotations',['show','view','edit','price']],['quotation-approval','Quotation Approval','quotations',['approve']],
 ['device-registration','Device Registration','devices',['show','view','create','edit','delete']],['device-user-mapping','Device User Mapping','devices',['show','view','edit']],['device-access','Device Access','devices',['show','view','approve']],
 ['archive-backup','Backup','archiveRestore',['show','view','create']],['archive-download','Backup Download','archiveRestore',['export']],['archive-restore','Restore','archiveRestore',['import','approve']],['archive-delete','Archive Delete','archiveRestore',['delete']],['validator-operation','Validator Actions','validator',['show','view','create']],['qr-barcode-operation','QR / Barcode Tools','qr',['show','view','create']],['sync-operation','Sync Operations','syncCenter',['show','view','create']]
];
const FUNCTIONS = FUNCTION_SPEC.map(([key,name,parent,actions]) => fn(key,name,parent,actions));
const REPORTS = [['bin-wise-stock','Bin Wise Stock Report'],['user-dealer-wise','User & Dealer Wise Report'],['raw-upi','Raw UPI Report'],['upi-scan-record','UPI Scan Record Report'],['user-id-wise-scan','User ID Wise Scan Report'],['local-parts','Local Part Report'],['scan-register','Scan Register Report'],['invalid-scan-report','Invalid Scan Report'],['multiple-bin-location-alert','Multiple Bin Location Alert Report'],['stock-summary','Stock Summary'],['product-group-summary','Product Group Summary'],['short','Short Report'],['excess','Excess Report'],['movement_wise_stock_analysis','Movement Wise Stock Analysis'],['damage','Damage Report'],['category-wise-variance-summary','Category Wise Variance Summary'],['partwise-inventory-audit','Part Ledger / Inventory Audit'],['parts-inventory-refresh-template','Part Inventory Refresh Template'],['download-complete-audit-pack','Complete Audit Pack'],['reconciliation-report','Reconciliation Report'],['dealer-reconciliation-report','Dealer Reconciliation Report'],['new-part-identification','New Part Identification Report']].map(([key,name]) => define(`report:${key}`,name,'tab:reports',key === 'new-part-identification' ? ['show','view','export','print','approve'] : ['show','view','export','print'],'report'));
REPORTS.push(define('report:historical-audit-data', 'Historical Audit Data', 'tab:reports', ['show','view','export','print'], 'report'));
REPORTS.find(item => item.id === 'report:partwise-inventory-audit').name = 'Part Inventory Audit Report';
const RESOURCES = [...NAVIGATION,...FUNCTIONS,...REPORTS];
const role = value => String(value || '').trim().toLowerCase();
const LEGACY_RESOURCE_IDS = { 'part-master': 'function:part-master', inventory: 'function:scan-regular-part' };
const resourceById = id => RESOURCES.find(resource => resource.id === (LEGACY_RESOURCE_IDS[id] || id));
const blank = resource => Object.fromEntries(ACTIONS.map(action => [action,false]));
const permitted = (resource, actions) => { const result = blank(resource); actions.forEach(action => { if (resource.actions.includes(action)) result[action] = true; }); return result; };
// A role must remain usable before a Super Admin has opened the permission
// editor.  Earlier policy records granted scanner functions but omitted their
// parent tabs, which hid every tab and caused API calls to be denied.  These
// are safe operational defaults; a saved role/user policy can still remove a
// permission explicitly below.
const OPERATOR_TABS = new Set(['tab:dashboard', 'tab:scan', 'tab:reports', 'tab:binTransfer', 'tab:master']);
const AUDIT_FUNCTIONS = new Set([
  'function:scan-manual-entry', 'function:scan-regular-part', 'function:scan-local-part',
  'function:scan-save-manual', 'function:scan-barcode', 'function:scan-bin-create', 'function:scan-history',
  'function:bin-source', 'function:bin-destination', 'function:bin-transfer-operation',
  'function:bin-transfer-history', 'function:bin-label-print', 'function:part-master'
]);
function roleDefaultPermissions(resource, current) {
  // The existing Admin shell exposes application navigation. Keep those tabs
  // visible when no explicit role/user policy overrides them; child actions
  // remain independently permissioned below.
  if (current === 'admin' && resource.kind === 'module' && resource.id !== 'tab:accessControl') {
    return permitted(resource, ['show', 'view']);
  }
  if (!['audit_user', 'mobile_user'].includes(current)) return blank(resource);
  if (resource.id === 'tab:reports') return permitted(resource, ['show', 'view']);
  // Keep backward-compatible role baseline for existing audit accounts;
  // explicit role/user false grants still override it per action below.
  // Reports are available only when explicitly granted in the role or user
  // policy. An Audit User role grant therefore acts as a report allowlist.
  if (resource.kind === 'report') return current === 'audit_user' ? blank(resource) : permitted(resource, ['show', 'view']);
  if (resource.kind === 'module') return OPERATOR_TABS.has(resource.id) ? permitted(resource, ['show', 'view']) : blank(resource);
  if (resource.id === 'function:scan-bin-create' && current === 'mobile_user') return blank(resource);
  if (current === 'audit_user' && resource.id === 'function:scan-history') return permitted(resource, ['show', 'view']);
  if (OPERATOR_TABS.has(resource.id) && resource.id !== 'tab:reports') return permitted(resource, ['show', 'view']);
  if (AUDIT_FUNCTIONS.has(resource.id)) {
    const actions = ['show', 'view'];
    if (resource.id === 'function:scan-regular-part' || resource.id === 'function:scan-local-part') actions.push('create', 'edit');
    if (resource.id === 'function:scan-save-manual' || resource.id === 'function:scan-barcode' || resource.id === 'function:scan-bin-create' || resource.id === 'function:bin-transfer-operation') actions.push('create');
    if (resource.id === 'function:bin-label-print') actions.push('print');
    return permitted(resource, actions);
  }
  return blank(resource);
}
function normalizePolicy(policy) { const value = policy && typeof policy === 'object' ? policy : {}; return { version: 2, roles: value.roles && typeof value.roles === 'object' ? value.roles : {}, users: value.users && typeof value.users === 'object' ? value.users : {} }; }
async function loadPolicy() { const setting = await Setting.findOne({ key: POLICY_KEY }).lean(); return normalizePolicy(setting?.value || setting?.data?.value); }
function normalizedOverride(input = {}) { return Object.fromEntries(ACTIONS.map(action => [action,input[action] === true])); }
function effectivePermissions(policy, user, resourceId) {
 const resource = resourceById(resourceId); if (!resource) return blank({}); if (role(user?.role) === 'super_admin') return Object.fromEntries(ACTIONS.map(action => [action,true]));
 const canonicalId = LEGACY_RESOURCE_IDS[resourceId] || resourceId;
 const current = role(user?.role), result = roleDefaultPermissions(resource, current);
 const rolePolicy = policy?.roles?.[current] || {};
 const roleOverride = rolePolicy[canonicalId] || rolePolicy[resourceId] || {};
 const userPolicy = policy?.users?.[String(user?.id || user?._id || '')] || {};
 const userOverride = userPolicy[canonicalId] || userPolicy[resourceId] || {};
 const roleHasReportPolicy = Object.keys(rolePolicy).some(key => key.startsWith('report:'));
 const userHasReportPolicy = Object.keys(userPolicy).some(key => key.startsWith('report:'));
 const reportAllowlist = resource.kind === 'report' && (roleHasReportPolicy || userHasReportPolicy);
 // Admin, Audit User, and Mobile User report access is configured through
 // the Report Permissions matrix. Do not expose every report by role default.
 if (resource.kind === 'report' && ['admin', 'audit_user', 'mobile_user'].includes(current)) Object.assign(result, blank(resource));
 // Admin may find parts by default. Changes require an explicit grant.
 if (current === 'admin' && canonicalId === 'function:part-master') Object.assign(result, permitted(resource, ['show','view']));
 if (current === 'admin' && canonicalId === 'function:scan-history') Object.assign(result, permitted(resource, ['show','view']));
 if (current === 'admin' && canonicalId === 'function:scan-barcode') Object.assign(result, permitted(resource, ['show','view']));
 // Existing Admin accounts operate the Bin Transfer workspace. Keep its
 // established controls usable when no explicit role/user override exists.
 if (current === 'admin' && resource.parentId === 'tab:binTransfer') Object.assign(result, permitted(resource, resource.actions));
 // Explicit role actions govern every user tagged with that role. Individual
 // overrides apply only where the role leaves an action unspecified.
 resource.actions.forEach(action => {
   const roleReportOverride = resource.kind === 'report' && resource.id === 'report:invalid-scan-report'
     ? (rolePolicy['report:wrong-not-found-master'] || {})[action]
     : undefined;
   const userReportOverride = resource.kind === 'report' && resource.id === 'report:invalid-scan-report'
     ? (userPolicy['report:wrong-not-found-master'] || {})[action]
     : undefined;
   if (typeof roleOverride[action] === 'boolean') result[action] = roleOverride[action];
   else if (typeof roleReportOverride === 'boolean') result[action] = roleReportOverride;
   else if (typeof userOverride[action] === 'boolean' && !(resource.kind === 'report' && roleHasReportPolicy)) result[action] = userOverride[action];
   else if (typeof userReportOverride === 'boolean' && !(resource.kind === 'report' && roleHasReportPolicy)) result[action] = userReportOverride;
   if (resource.kind === 'report' && reportAllowlist && !Object.hasOwn(roleOverride, action) && !Object.hasOwn(userOverride, action) && !Object.hasOwn(rolePolicy['report:wrong-not-found-master'] || {}, action) && !Object.hasOwn(userPolicy['report:wrong-not-found-master'] || {}, action)) result[action] = false;
 });
 // Import is the grant for the whole dealer-stock upload workflow, including
 // opening its panel, downloading its template and reviewing uploaded stock.
 if (canonicalId === 'function:recon-excel-upload' && result.import) { result.show = true; result.view = true; }
 // These boundaries are never delegated through the policy editor.
 if (['function:part-master-export','function:part-master-price','tab:accessControl'].includes(resourceId)) return blank(resource); return result;
}
const effectiveAccess = (policy,user) => Object.fromEntries(RESOURCES.map(resource => [resource.id,effectivePermissions(policy,user,resource.id)]));
const methodAction = method => method === 'GET' ? 'view' : method === 'DELETE' ? 'delete' : method === 'POST' ? 'create' : 'edit';
const requirement = (key,action) => ({ resourceId: `function:${key}`,action });
function requestRequirement(req) {
 const base=String(req.baseUrl||'').toLowerCase(), path=String(req.path||'').toLowerCase(), method=String(req.method||'GET').toUpperCase(), format=String(req.query?.format||'').toLowerCase();
 if (base === '/api/reports') { const raw=path.replace(/^\//,'').split('/')[0]; if (raw === 'download-complete-audit-pack') return {resourceId:'report:download-complete-audit-pack',action:'export'}; const key=({'bin-wise':'bin-wise-stock','bin-stock':'bin-wise-stock','wrong-not-found-master':'invalid-scan-report','duplicate-scans':'scan-register','valid-scans':'scan-register','device-wise':'scan-register'})[raw]||raw; return {resourceId:`report:${key}`,action:raw === 'new-part-identification' && method === 'POST' ? 'approve' : format?(format==='pdf'?'print':'export'):'view'}; }
 if (base === '/api/local-parts') return requirement('scan-local-part',methodAction(method));
 if (base === '/api/excel-stock-upload') return requirement('scan-excel-upload',method==='GET'?'view':method==='DELETE'?'delete':/approve|save|commit/.test(path)?'approve':'import');
 if (['/api/master','/api/master-parts','/api/master-catalogue'].includes(base)) return requirement(/export|download/.test(path)?'part-master-export':/price|mrp|dlc/.test(path)?'part-master-price':/upload|import/.test(path)?'part-master-import':'part-master',/export|download/.test(path)?'export':/price|mrp|dlc/.test(path)?'price':/upload|import/.test(path)?'import':methodAction(method));
 if (['/api/inventory','/api/scans','/api/scan'].includes(base)) {
   if (base === '/api/scans' && path === '/audit-count') return requirement(
    String(req.body?.captureMode || '').toUpperCase() === 'SNAPSHOT' ? 'scan-save-manual' : 'scan-barcode',
    'create'
   );
   if (base === '/api/scans' && ['/validate-bin','/set-bin','/resolve-bin'].includes(path)) {
    const source = req.query?.source || req.body?.source;
    return requirement(source === 'manual' ? 'scan-manual-entry' : 'scan-barcode', 'view');
   }
   if (base === '/api/scans' && path === '/create-bin') return requirement('scan-bin-create','create');
  return requirement(/history|export/.test(path)?'scan-history':/barcode|qr/.test(path)?'scan-barcode':method==='GET'?'scan-history':'scan-regular-part',/export/.test(path)?'export':methodAction(method));
 }
 if (base === '/api/bin-transfer') {
  if (/^\/labels\/logs(?:\/|$)/.test(path)) return requirement('bin-label-print',format?'export':'view');
  if (/^\/labels\/log(?:\/|$)/.test(path)) return requirement('bin-label-print','print');
  if (/^\/labels\/preview(?:\/|$)/.test(path)||/^\/(?:label-parts|source-bins)(?:\/|$)/.test(path)) return requirement('bin-label-print','view');
  if (method === 'GET' && /^\/(?:bins|source-bins|destination-bins|to-bins)(?:\/|$)/.test(path)) return requirement('bin-source','view');
  if (method === 'GET' && /^\/parts(?:\/|$)/.test(path)) return requirement('bin-transfer-operation','view');
  if (method === 'GET' && /^\/history(?:\/|$)/.test(path)) return requirement('bin-transfer-history','view');
  return requirement(/history/.test(path)?'bin-transfer-history':/label/.test(path)?'bin-label-print':'bin-transfer-operation',/export/.test(path)?'export':/print/.test(path)?'print':methodAction(method));
 }
 if (base === '/api/reconciliation'||base === '/api/dealer-stock') {
  if (method === 'GET' && (path === '/' || /^\/(?:report|final-summary|movement-analysis)(?:\/|$)/.test(path))) return requirement('recon-final-summary',format?(format==='pdf'?'print':'export'):'view');
  if (method === 'GET' && /^\/(?:dealer-stock-template|stock-preview|preview|stock-upload-history)(?:\/|$)/.test(path)) return requirement('recon-excel-upload','view');
  return requirement(/approve/.test(path)?'recon-approve':/duplicate/.test(path)?'recon-duplicate-part':/wrong/.test(path)?'recon-wrong-part':/upload/.test(path)?'recon-excel-upload':'recon-manual-upload',/approve/.test(path)?'approve':/upload/.test(path)?'import':methodAction(method));
 }
 if (base === '/api/quotations') return requirement(/settings/.test(path)?'quotation-rate-settings':/preview/.test(path)?'quotation-preview':/pdf|download/.test(path)?'quotation-pdf-export':/status/.test(path)?'quotation-approval':method==='POST'?'quotation-create':method==='PUT'?'quotation-edit':'quotation-create',/pdf|download/.test(path)?'export':/preview/.test(path)?'print':/status/.test(path)?'approve':methodAction(method));
 if (base === '/api/devices') return requirement(/map|user/.test(path)?'device-user-mapping':/access/.test(path)?'device-access':'device-registration',methodAction(method));
 if (['/api/backup','/api/audit-backup'].includes(base)) return requirement(/restore/.test(path)?'archive-restore':/download|export/.test(path)?'archive-download':method==='DELETE'?'archive-delete':'archive-backup',/restore/.test(path)?'import':/download|export/.test(path)?'export':methodAction(method));
 if (base === '/api/users') return requirement('user-management',methodAction(method));
 if (base === '/api/qr' && method === 'GET' && ['/pairing','/bins'].includes(path)) return requirement('scan-barcode','view');
 if (base === '/api/qr') return requirement('qr-barcode-operation',methodAction(method)); return null;
}
async function logAccess(req, item, success, reason='') { try { await ScanAuditLog.create({action:success?'ACCESS_ALLOWED':'ACCESS_DENIED',reason:reason||item.action,remarks:item.resourceId,dealerCode:req.activeDealerId||'',auditId:req.authorizedAuditId||'',performedByUserId:req.user?.id||'',performedByUsername:req.user?.username||'',performedByName:req.user?.name||'',performedByRole:req.user?.role||'',ipAddress:req.ip||'',userAgent:req.get?.('user-agent')||'',timestamp:new Date()}); } catch (_) {} }
async function enforceRequestAccess(req,res,next) { if (String(req.baseUrl||'') === '/api/access-control') return next(); const item=requestRequirement(req); if (!item||role(req.user?.role)==='super_admin') return next(); const resource=resourceById(item.resourceId), policy=await loadPolicy(), moduleAccess=resource?.parentId ? effectivePermissions(policy,req.user,resource.parentId) : null; const auditReportWorkspace = role(req.user?.role)==='audit_user' && String(req.baseUrl||'').toLowerCase()==='/api/reports'; if (!resource||!resource.actions.includes(item.action)||!effectivePermissions(policy,req.user,item.resourceId)[item.action]||(moduleAccess && !auditReportWorkspace && (!moduleAccess.show||!moduleAccess.view))) { await logAccess(req,item,false,`Permission denied by Access Control: ${req.method} ${req.path}`); return res.status(403).json({success:false,code:'ACCESS_CONTROL_DENIED',message:'This action is not permitted for your account.'}); } return next(); }
module.exports={POLICY_KEY,ACTIONS,NAVIGATION,FUNCTIONS,REPORTS,RESOURCES,loadPolicy,normalizePolicy,normalizedOverride,effectivePermissions,effectiveAccess,requestRequirement,enforceRequestAccess,logAccess};
