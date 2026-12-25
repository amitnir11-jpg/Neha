const express = require('express');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const PasswordResetToken = require('../models/PasswordResetToken');
const auth = require('./auth');
const authSessions = require('../services/AuthSessionService');

const router = express.Router();

router.use(auth.requireAuth, auth.requireAdmin);

router.get('/', async (req, res) => {
  try {
    const users = await User.find({}).sort({ approved: 1, createdAt: -1 }).lean();
    const sessionSettings = await authSessions.getSettings();
    const dealerAccessByUser = await auth.userDealerAccessCodesByUser(users);
    const cleaned = users.map((user) => ({
      ...auth.cleanPublicUser(user),
      dealerAccess: dealerAccessByUser.get(String(user._id || user.id || '')) || auth.normalizeDealerAccess(user.dealerAccess),
      session: authSessions.sessionInfo(user, sessionSettings)
    }));
    res.json({ success: true, users: cleaned });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post(['/', '/create'], async (req, res) => {
  try {
    if (auth.normalizeRole(req.body.role, '') === 'super_admin' && auth.normalizeRole(req.user.role) !== 'super_admin') return res.status(403).json({ success: false, message: 'Only a Super Admin may create a Super Admin account.' });
    const approved = req.body.approved !== false && req.body.approved !== 'false';
    const active = req.body.active !== false && req.body.active !== 'false' && req.body.isActive !== false && req.body.isActive !== 'false';
    const user = await auth.createUserFromPayload(req.body, {
      role: auth.normalizeRole(req.body.role || 'audit_user'),
      active,
      approved,
      approvedBy: req.user.username || req.user.name || 'admin'
    });
    const dealerAccess = await auth.userDealerAccessCodes(user);
    res.status(201).json({ success: true, user: { ...auth.cleanPublicUser(user), dealerAccess } });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.put('/:id', async (req, res) => {
  try {
    await auth.protectSuperAdminMutation(req.user, req.params.id, { role: req.body.role, active: req.body.active, isActive: req.body.isActive, approved: req.body.approved });
    const update = {
      name: String(req.body.name || req.body.userName || '').trim(),
      username: auth.cleanUsername(req.body.username || req.body.userId || req.body.email),
      email: String(req.body.email || req.body.userId || '').trim().toLowerCase(),
      mobileNumber: String(req.body.mobileNumber || req.body.mobile || '').trim(),
      role: auth.normalizeRole(req.body.role || 'audit_user'),
      responsibility: String(req.body.responsibility || '').trim(),
      dealerAccess: auth.normalizeDealerAccess(req.body.dealerAccess),
      active: req.body.active !== false && req.body.active !== 'false',
      isActive: req.body.active !== false && req.body.active !== 'false',
      approved: req.body.approved !== false && req.body.approved !== 'false'
    };
    if (!update.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(update.email)) {
      return res.status(400).json({ success: false, message: 'Registered email address is required.' });
    }
    if (['audit_user', 'mobile_user'].includes(update.role) && (!update.dealerAccess.length || update.dealerAccess.includes('ALL'))) {
      return res.status(400).json({ success: false, message: 'Audit and Mobile users must be assigned to at least one specific dealer.' });
    }
    if (update.approved) update.approvedAt = new Date();
    else update.approvedAt = undefined;
    if (!update.name) delete update.name;
    if (!update.username) delete update.username;
    if (!update.email) delete update.email;
    const user = await User.findByIdAndUpdate(req.params.id, update, { new: true, runValidators: true });
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    await auth.syncUserDealerMappings(user._id, update.dealerAccess);
    const dealerAccess = await auth.userDealerAccessCodes(user);
    return res.json({ success: true, user: { ...auth.cleanPublicUser(user), dealerAccess } });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
});

async function resetUserSecret(req, res) {
  const perfStartedAt = Date.now();
  try {
    const password = String(req.body.password || '').trim();
    const pin = String(req.body.pin || '').trim();
    if (!password && !pin) {
      return res.status(400).json({ success: false, message: 'Password or 4-digit PIN is required' });
    }
    if (pin && !/^\d{4}$/.test(pin)) {
      return res.status(400).json({ success: false, message: 'PIN must be exactly 4 digits' });
    }

    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    await auth.protectSuperAdminMutation(req.user, req.params.id, {});

    const [passwordHash, pinHash] = await Promise.all([
      password ? bcrypt.hash(password, 10) : Promise.resolve(null),
      pin ? bcrypt.hash(pin, 10) : Promise.resolve(null)
    ]);
    if (password) {
      user.passwordHash = passwordHash;
      user.password = passwordHash;
      user.passwordChangedAt = new Date();
      user.activeSessionId = '';
      user.activeSessionStartedAt = null;
      user.activeSessionLastActivityAt = null;
      user.activeSessionDeviceId = '';
      user.activeSessionDeviceType = '';
      user.activeSessionDealerCode = '';
    }
    if (pin) {
      user.pinHash = pinHash;
      user.pin = pinHash;
    }
    user.forcePasswordChange = req.body.forcePasswordChange === true || req.body.forcePasswordChange === 'true';
    user.resetOtpHash = '';
    user.resetTokenHash = '';
    user.resetExpiresAt = undefined;
    user.resetRequestedAt = undefined;
    await user.save();
    if (password) {
      await Promise.all([
        PasswordResetToken.updateMany({ userId: String(user._id), appEnv: String(process.env.APP_ENV || 'production').trim().toLowerCase(), usedAt: null }, { $set: { usedAt: new Date() } }),
        authSessions.audit('auth.password_reset.admin', user, req, { message: 'Administrator changed the account password.' })
      ]);
    }

    const dealerAccess = await auth.userDealerAccessCodes(user);
    if (password && process.env.AUTH_PERF_LOGS === 'true') console.info('[PASSWORD_UPDATE_PERF]', JSON.stringify({
      durationMs: Date.now() - perfStartedAt, status: 'committed', method: 'administrator'
    }));
    return res.json({
      success: true,
      user: { ...auth.cleanPublicUser(user), dealerAccess },
      message: password && pin ? 'Password and PIN reset' : password ? 'Password reset' : 'PIN reset'
    });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
}

router.put('/:id/password', resetUserSecret);
router.post('/:id/password', resetUserSecret);
router.put('/:id/reset-password', resetUserSecret);
router.post('/:id/reset-password', resetUserSecret);

router.put('/:id/approve', async (req, res) => {
  try {
    await auth.protectSuperAdminMutation(req.user, req.params.id, { active: true, isActive: true, approved: true });
    const user = await User.findByIdAndUpdate(
      req.params.id,
      {
        approved: true,
        active: true,
        isActive: true,
        approvedBy: req.user.username || req.user.name || 'admin',
        approvedAt: new Date()
      },
      { new: true }
    );
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    return res.json({ success: true, user: auth.cleanPublicUser(user), message: 'User approved' });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.put('/:id/block', async (req, res) => {
  try {
    const active = req.body.active === true || req.body.active === 'true';
    await auth.protectSuperAdminMutation(req.user, req.params.id, { active, isActive: active });
    const user = await User.findByIdAndUpdate(req.params.id, { active, isActive: active }, { new: true });
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    return res.json({ success: true, user: auth.cleanPublicUser(user), message: active ? 'User activated' : 'User blocked' });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.put('/:id/role', async (req, res) => {
  try {
    const role = auth.ROLES.includes(auth.normalizeRole(req.body.role, '')) ? auth.normalizeRole(req.body.role, '') : '';
    if (!role) return res.status(400).json({ success: false, message: 'Valid role is required' });
    await auth.protectSuperAdminMutation(req.user, req.params.id, { role });
    const user = await User.findByIdAndUpdate(req.params.id, { role }, { new: true });
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    return res.json({ success: true, user: auth.cleanPublicUser(user), message: 'Role updated' });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    if (String(req.params.id) === String(req.user.id)) {
      return res.status(400).json({ success: false, message: 'You cannot delete your own logged-in admin user' });
    }
    await auth.protectSuperAdminMutation(req.user, req.params.id, { delete: true });
    const user = await User.findByIdAndDelete(req.params.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    return res.json({ success: true, deletedCount: 1, message: 'User deleted. This user can no longer login.' });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.put('/:id/permissions', async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(req.params.id, { permissions: auth.normalizePermissions(req.body.permissions || req.body) }, { new: true });
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    return res.json({ success: true, user: auth.cleanPublicUser(user) });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
