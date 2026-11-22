const express = require('express');
const auth = require('./auth');
const User = require('../models/User');
const Dealer = require('../models/Dealer');
const Audit = require('../models/Audit');
const ScanAuditLog = require('../models/ScanAuditLog');
const Setting = require('../models/Setting');
const { withDatabaseTransaction } = require('../services/prisma');
const control = require('../services/AccessControlService');
const router = express.Router();
router.use(auth.requireAuth, auth.requireSuperAdmin);

router.get('/registry', async (_req, res) => res.json({ success: true, actions: control.ACTIONS, resources: control.RESOURCES, modules: control.NAVIGATION, functions: control.FUNCTIONS, reports: control.REPORTS }));
router.get('/policy', async (req, res) => res.json({ success: true, policy: await control.loadPolicy(), effective: control.effectiveAccess(await control.loadPolicy(), req.user) }));
async function previewAccess(req, res) {
  const selectedId = String(req.query.userId || req.body?.userId || '').trim();
  const selectedRole = auth.normalizeRole(req.query.role || req.body?.role || 'audit_user');
  const user = selectedId ? await User.findById(selectedId).lean() : { id: `role:${selectedRole}`, role: selectedRole };
  if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
  // POST is intentionally preview-only: it evaluates the unsaved editor
  // state and never persists it, so Super Admin can verify before Save.
  const policy = req.method === 'POST' ? control.normalizePolicy(req.body?.policy) : await control.loadPolicy();
  return res.json({ success: true, effective: control.effectiveAccess(policy, user) });
}
router.get('/preview', previewAccess);
router.post('/preview', previewAccess);
router.get('/users', async (_req, res) => {
  const users = await User.find({}).sort({ name: 1, username: 1 }).lean();
  res.json({ success: true, users: users.map(auth.cleanPublicUser) });
});
router.get('/assignments', async (_req, res) => {
  const [users, dealers, audits] = await Promise.all([User.find({}).lean(), Dealer.find({ active: { $ne: false } }).lean(), Audit.find({}).sort({ createdAt: -1 }).lean()]);
  res.json({ success: true, assignments: users.map((user) => ({ userId: String(user._id || user.id), username: user.username, name: user.name, role: auth.normalizeRole(user.role), dealerCodes: auth.normalizeDealerAccess(user.dealerAccess), dealerName: dealers.find((dealer) => auth.normalizeAccessCode(dealer.dealerCode) === auth.normalizeAccessCode(user.dealerAccess?.[0]))?.dealerName || '', auditId: user.auditId || '', auditStatus: audits.find((audit) => String(audit.auditId || '') === String(user.auditId || ''))?.auditStatus || '' })) });
});
router.put('/policy', async (req, res) => {
  const policy = control.normalizePolicy(req.body?.policy);
  // One findOneAndUpdate is atomic. Avoid opening a separate serializable
  // transaction here: the Settings adapter already uses the active database
  // connection and the extra transaction could terminate a local save request.
  const old = await control.loadPolicy();
  await Setting.findOneAndUpdate({ key: control.POLICY_KEY }, { key: control.POLICY_KEY, value: policy, data: { key: control.POLICY_KEY, value: policy } }, { upsert: true, new: true });
  await control.logAccess(req, { resourceId: 'access-control-policy', action: 'edit' }, true, JSON.stringify({ previous: old, next: policy }).slice(0, 4000));
  res.json({ success: true, policy });
});
router.put('/assignments/:userId', async (req, res) => {
  const dealerAccess = auth.normalizeDealerAccess(req.body?.dealerAccess);
  const auditId = String(req.body?.auditId || '').trim();
  const user = await User.findById(req.params.userId);
  if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
  if (auth.normalizeRole(user.role) !== 'super_admin' && (!dealerAccess.length || dealerAccess.includes('ALL'))) return res.status(400).json({ success: false, message: 'Non-Super-Admin users require one assigned dealer.' });
  await withDatabaseTransaction(async () => { await User.findByIdAndUpdate(req.params.userId, { dealerAccess, auditId }); await auth.syncUserDealerMappings(req.params.userId, dealerAccess); });
  res.json({ success: true });
});
router.get('/logs', async (_req, res) => { const logs = await ScanAuditLog.find({ action: { $in: ['ACCESS_ALLOWED', 'ACCESS_DENIED'] } }).sort({ timestamp: -1 }).limit(500).lean(); res.json({ success: true, logs }); });
module.exports = router;
