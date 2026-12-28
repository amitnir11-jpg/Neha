const AUDIT_ROLES = new Set(['audit_user', 'staff', 'supervisor', 'scanner', 'outward_counter']);

function canModifyScans(user) {
  const role = String(user?.role || '').trim().toLowerCase();
  return ['admin', 'super_admin'].includes(role) || AUDIT_ROLES.has(role);
}

function assertScanModificationAccess(req, scan, options = {}) {
  const user = req?.user;
  const role = String(user?.role || '').trim().toLowerCase();
  const deny = (message) => { const error = new Error(message); error.status = 403; throw error; };
  if (options.inwardQuantityAddition === true) {
    if (String(scan?.scanType || scan?.type || '').trim().toUpperCase() !== 'INWARD') {
      deny('Only inward scans can add manual bin quantity.');
    }
    if (!user || user.permissions?.canScanInward !== true) {
      deny('Your account is not permitted to perform INWARD scans.');
    }
  } else if (options.mobileCorrection === true) {
    const requestDeviceId = String(options.deviceId || req?.body?.deviceId || '').trim();
    const scanDeviceId = String(scan?.deviceId || '').trim();
    if (role !== 'mobile_user' || !requestDeviceId || requestDeviceId !== scanDeviceId) {
      deny('This mobile device cannot correct the selected scan.');
    }
  } else if (!canModifyScans(user)) {
    deny('Scan modification permission required.');
  }
  const dealer = String(scan?.dealerCode || '').trim().toUpperCase();
  const activeDealer = String(req?.activeDealerId || '').trim().toUpperCase();
  if (scan && activeDealer && activeDealer !== dealer) deny('Scan belongs to another dealer.');
  if (['admin', 'super_admin'].includes(role) || !scan) return;
  const access = (Array.isArray(user.dealerAccess) ? user.dealerAccess : []).map(code => String(code).trim().toUpperCase());
  if (!dealer || !access.includes(dealer)) deny('Unauthorized dealer access.');
  if (req.authorizedAuditId && String(scan.auditId || '') !== String(req.authorizedAuditId)) deny('Scan belongs to another audit.');
}

function requireScanModification(req, res, next) {
  try { assertScanModificationAccess(req); return next(); }
  catch (error) { return res.status(error.status).json({ success: false, message: error.message }); }
}

module.exports = { canModifyScans, assertScanModificationAccess, requireScanModification };
