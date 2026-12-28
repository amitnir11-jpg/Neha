const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Dealer = require('../models/Dealer');
const UserDealerMapping = require('../models/UserDealerMapping');
const Audit = require('../models/Audit');
const AuditLog = require('../models/AuditLog');
const Device = require('../models/Device');
const PasswordResetToken = require('../models/PasswordResetToken');
const passwordReset = require('../services/PasswordResetService');
const authenticationRecovery = require('../services/AuthenticationRecoveryService');
const accessControl = require('../services/AccessControlService');
const authSessions = require('../services/AuthSessionService');
const { getActiveAudit, publicAudit } = require('../utils/audit');
const { isDatabaseConnectionError } = require('../utils/databaseErrors');
const { clearCache } = require('../utils/safeCache');
const { getPrismaClient, withDatabaseTransaction } = require('../services/prisma');

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || 'daksh_inventory_secret';
const DEFAULT_ADMIN_USERNAME = String(process.env.DEFAULT_ADMIN_USERNAME || 'admin').trim().toLowerCase();
const DEFAULT_ADMIN_PASSWORD = String(process.env.DEFAULT_ADMIN_PASSWORD || 'admin');
const MOBILE_TOKEN_TTL = String(process.env.MOBILE_JWT_EXPIRES_IN || '3650d').trim() || '3650d';
const AUTH_COOKIE_NAME = 'daksh_auth';
// Keep browser sessions alive until explicit logout. Server side session state
// remains authoritative and can still be ended by logout or an administrator.
const AUTH_COOKIE_MAX_AGE_SECONDS = 10 * 365 * 24 * 60 * 60;
const ROLES = ['super_admin', 'admin', 'audit_user', 'mobile_user'];
const LEGACY_ROLE_MAP = {
  super_admin: 'super_admin',
  'super admin': 'super_admin',
  admin: 'admin',
  audit_user: 'audit_user',
  mobile_user: 'mobile_user',
  staff: 'audit_user',
  supervisor: 'audit_user',
  scanner: 'audit_user',
  outward_counter: 'audit_user'
};

function safeRequestUrl(req) {
  try {
    const parsed = new URL(req.originalUrl || '/', 'http://localhost');
    ['token', 'resetToken', 'otp'].forEach((key) => parsed.searchParams.delete(key));
    return `${parsed.pathname}${parsed.search}`;
  } catch (_) {
    return '/';
  }
}

function normalizeRole(value, fallback = 'audit_user') {
  const role = String(value || '').trim().toLowerCase();
  return LEGACY_ROLE_MAP[role] || fallback;
}

function isAdminRole(value) {
  return ['admin', 'super_admin'].includes(normalizeRole(value));
}

function canSeeAllDealers(value) {
  return normalizeRole(typeof value === 'object' ? value?.role : value) === 'super_admin';
}

function roleDisplayName(role) {
  return {
    super_admin: 'Super Admin',
    admin: 'Admin',
    audit_user: 'Audit User',
    mobile_user: 'Mobile User'
  }[normalizeRole(role)] || 'Audit User';
}

function publicUser(user) {
  const role = normalizeRole(user.role);
  return {
    id: user._id,
    username: user.username,
    email: user.email,
    name: user.name,
    mobileNumber: user.mobileNumber || '',
    role,
    roleName: roleDisplayName(role),
    responsibility: user.responsibility || '',
    dealerAccess: normalizeDealerAccess(user.dealerAccess),
    permissions: user.permissions || {},
    approved: user.approved !== false,
    forcePasswordChange: user.forcePasswordChange === true,
    active: user.isActive !== undefined ? user.isActive !== false : user.active !== false,
    isActive: user.isActive !== undefined ? user.isActive !== false : user.active !== false
  };
}

function signToken(user, sessionId, expiresIn = '3650d') {
  // JWT iat is normally rounded down to whole seconds. A password reset
  // records passwordChangedAt with millisecond precision and sessionIsCurrent
  // rejects tokens older than ceil(passwordChangedAt / 1000). If login occurs
  // in the same second as the reset, a freshly issued token can therefore be
  // rejected immediately. Round the new token's iat up so it is unambiguously
  // issued after the password-change boundary; older tokens remain invalid.
  const issuedAt = Math.ceil(Date.now() / 1000);
  return jwt.sign({ ...publicUser(user), sid: sessionId, iat: issuedAt }, JWT_SECRET, { expiresIn });
}

function signMobileToken(user, sessionId) {
  return signToken(user, sessionId, MOBILE_TOKEN_TTL);
}

function requestIsSecure(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return Boolean(req.secure || forwardedProto === 'https');
}

function setAuthCookie(res, req, token) {
  const value = encodeURIComponent(String(token || ''));
  const attributes = [
    `${AUTH_COOKIE_NAME}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${AUTH_COOKIE_MAX_AGE_SECONDS}`
  ];
  if (requestIsSecure(req)) attributes.push('Secure');
  res.append('Set-Cookie', attributes.join('; '));
}

function clearAuthCookie(res, req) {
  const attributes = [`${AUTH_COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0', 'Expires=Thu, 01 Jan 1970 00:00:00 GMT'];
  if (requestIsSecure(req)) attributes.push('Secure');
  res.append('Set-Cookie', attributes.join('; '));
}

function readCookie(req, name) {
  const header = String(req.headers.cookie || '');
  for (const item of header.split(';')) {
    const [rawName, ...rawValue] = item.trim().split('=');
    if (rawName !== name) continue;
    try {
      return decodeURIComponent(rawValue.join('='));
    } catch (error) {
      return '';
    }
  }
  return '';
}

async function requirePageAuth(req, res, next) {
  const token = readCookie(req, AUTH_COOKIE_NAME);
  if (!token) return res.redirect(302, '/?sessionExpired=1');

  try {
    const claims = jwt.verify(token, JWT_SECRET);
    const freshUser = await User.findOne({ _id: claims.id, approved: { $ne: false } }).lean();
    if (!freshUser || !isUserActive(freshUser) || !sessionIsCurrent(claims, freshUser)
      || !await authSessions.validate(freshUser, claims.sid, req)) throw new Error('Session is no longer active');
    req.user = { ...publicUser(freshUser), sessionId: claims.sid, dealerAccess: await userDealerAccessCodes(freshUser) };
    return next();
  } catch (error) {
    if (!['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError'].includes(error.name)
      && error.message !== 'Session is no longer active') {
      return res.status(503).send('The server is temporarily unavailable. Your login session has been retained. Please retry.');
    }
    clearAuthCookie(res, req);
    return res.redirect(302, '/?sessionExpired=1');
  }
}

async function authenticateSocket(socket, next) {
  const authHeader = String(socket.handshake.headers.authorization || '');
  const token = String(socket.handshake.auth?.token || (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '')).trim();
  if (!token) return next(new Error('Authentication required'));

  try {
    const claims = jwt.verify(token, JWT_SECRET);
    const freshUser = await User.findOne({ _id: claims.id, approved: { $ne: false } }).lean();
    if (!freshUser || !isUserActive(freshUser) || !sessionIsCurrent(claims, freshUser)
      || !await authSessions.validate(freshUser, claims.sid, socket.request)) return next(new Error('User session is inactive'));
    socket.user = { ...publicUser(freshUser), sessionId: claims.sid, dealerAccess: await userDealerAccessCodes(freshUser) };
    return next();
  } catch (error) {
    return next(new Error('Authentication required'));
  }
}

async function optionalAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : req.query.token;
    req.authTokenPresent = Boolean(token);
    req.authError = null;
    if (!token) {
      req.user = null;
      return next();
    }
    const claims = jwt.verify(token, JWT_SECRET);
    req.authTokenExpiresAt = Number(claims.exp || 0);
    const freshUser = await User.findOne({ _id: claims.id, approved: { $ne: false } }).lean();
    if (!freshUser || !isUserActive(freshUser) || !sessionIsCurrent(claims, freshUser)
      || !await authSessions.validate(freshUser, claims.sid, req)) throw new Error('Session is no longer active');
    req.user = claims;
    req.authenticatedUser = freshUser;
    return next();
  } catch (error) {
    req.user = null;
    req.authError = error;
    return next();
  }
}

async function requireAuth(req, res, next) {
  try {
    await optionalAuth(req, res, () => {});
    if (!req.user) {
      const authError = req.authError;
      const isTokenError = ['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError']
        .includes(authError?.name);
      if (authError && !isTokenError && authError.message !== 'Session is no longer active') {
        const databaseUnavailable = isDatabaseConnectionError(authError);
        return res.status(503).json({
          success: false,
          message: databaseUnavailable
            ? 'Database connection is temporarily unavailable. Your login session is retained; please retry.'
            : 'Authentication could not be verified right now. Your login session is retained; please retry.'
        });
      }
      return res.status(401).json({
        success: false,
        message: req.authTokenPresent ? 'Auth expired: please login again' : 'Login required'
      });
    }
    // optionalAuth already fetched this user and checked the current session
    // during this request. Reuse that result so requireAuth does not repeat
    // two database validations while still checking revocation on every request.
    const freshUser = req.authenticatedUser;
    if (!freshUser) {
      return res.status(401).json({
        success: false,
        message: 'User is inactive or not approved'
      });
    }
    const dealerAccess = await userDealerAccessCodes(freshUser);
    req.user = { ...publicUser({ ...freshUser, dealerAccess }), sessionId: req.user.sid, dealerAccess };
    const scopedRequest = isDealerScopedRequest(req);
    const dealerCodes = extractRequestDealerCodes(req);
    if (dealerCodes.length > 1) {
      return res.status(400).json({ success: false, message: 'Conflicting dealer context in request. Select one dealer and retry.' });
    }
    let requestedDealer = extractRequestDealer(req);
    // Resolve a single-dealer auditor's context from the backend mapping. The
    // client does not need to choose or persist an authoritative dealer.
    // Dealer scope is deliberately stricter than functional administration:
    // only Super Admin can see or switch across dealers.
    const canSeeAllDealers = req.user.role === 'super_admin';
    if (!requestedDealer && ['audit_user', 'mobile_user'].includes(req.user.role) && dealerAccess.length === 1 && dealerAccess[0] !== 'ALL') {
      requestedDealer = dealerAccess[0];
    }
    if (scopedRequest && (!requestedDealer || requestedDealer === 'ALL')) {
      return res.status(400).json({ success: false, message: 'Select exactly one dealer before accessing dealer data.' });
    }
    if (requestedDealer && requestedDealer !== 'ALL') {
      const access = await validateUserDealerAccess(req.user, requestedDealer, dealerAccess);
      if (!access.allowed) {
        return res.status(403).json({
          success: false,
          message: 'Unauthorized dealer access',
          requestedDealer: access.requestedDealer,
          userDealerAccess: access.userDealerAccess
        });
      }
      if (scopedRequest) {
        const dealer = await Dealer.findOne({ dealerCode: access.requestedDealer }).lean();
        // Super Admin must be able to finish the current audit after disabling
        // a dealer, so permanent cleanup can be started from its completed state.
        const allowInactiveForCompletion = isSuperAdminAuditCompletion(req);
        if (!dealer || dealer.isDeleted === true || (!allowInactiveForCompletion && (dealer.active === false || dealer.isActive === false))) {
          return res.status(400).json({ success: false, message: 'Selected dealer does not exist or is inactive.' });
        }
        req.authorizedDealer = { id: dealer._id || dealer.id, dealerCode: dealer.dealerCode };
        res.setHeader('X-Dealer-Code', dealer.dealerCode);
        res.setHeader('X-Dealer-Id', String(req.authorizedDealer.id));
      }
      applyRequestDealer(req, access.requestedDealer);
    } else if (requestedDealer === 'ALL' && !canSeeAllDealers) {
      return res.status(403).json({
        success: false,
        message: 'Only Super Admin can access All Dealers.'
      });
    } else if (!canSeeAllDealers && isDealerScopedRequest(req)) {
      return res.status(400).json({
        success: false,
        message: 'Select dealer first',
        userDealerAccess: dealerAccess
      });
    }
    const writeMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(req.method || '').toUpperCase());
    const dealerWriteBases = ['/api/scans', '/api/scan', '/api/inventory'];
    if (writeMethod && dealerWriteBases.includes(String(req.baseUrl || '').toLowerCase())
      && (!req.activeDealerId || req.activeDealerId === 'ALL')) {
      return res.status(400).json({ success: false, message: 'Select exactly one dealer before changing scan or inventory data.' });
    }
    const auditWriteBases = ['/api/scans', '/api/scan', '/api/inventory', '/api/reconciliation', '/api/bin-transfer'];
    if (writeMethod && !canSeeAllDealers && auditWriteBases.includes(String(req.baseUrl || '').toLowerCase())) {
      const dealerCode = req.activeDealerId || extractRequestDealer(req);
      const auditId = String(req.body?.auditId || req.body?.auditSessionId || req.query?.auditId || req.query?.auditSessionId || '').trim();
      const audit = auditId
        ? await Audit.findOne({ dealerCode, auditId }).lean()
        : await getActiveAudit({ dealerCode });
      const status = audit ? String(audit.auditStatus || audit.status || '').trim().toUpperCase() : '';
      if (!audit || !['ACTIVE', 'IN_PROGRESS', 'OPEN'].includes(status)) {
        return res.status(423).json({ success: false, code: 'AUDIT_NOT_WRITABLE', message: 'Changes are allowed only while the selected audit is ACTIVE.' });
      }
      req.authorizedAuditId = String(audit.auditId || audit._id || '');
    }
    const matrixError = matrixAccessError(req.user, req);
    if (matrixError) return res.status(403).json({ success: false, message: matrixError });
    // Admin Delete Manager has its own scan and permanent-cleanup audit trails.
    // Do not add a second dealer-scoped AuditLog write here: during permanent
    // cleanup the database guard intentionally rejects writes for that dealer,
    // which otherwise turns its read-only preview/count requests into 500s.
    if (writeMethod && ['/api/scans', '/api/scan', '/api/inventory', '/api/mobile', '/api/sync',
      '/api/bin-transfer', '/api/reconciliation', '/api/dealer-stock']
      .includes(String(req.baseUrl || '').toLowerCase())) {
      const serverDateTime = new Date();
      const dealerCode = String(req.activeDealerId || req.authorizedDealer?.dealerCode || extractRequestDealer(req) || '').trim().toUpperCase();
      req.auditStamp = { userId: String(req.user.id), sessionId: req.user.sessionId, dealerCode, serverDateTime };
      await AuditLog.create({ eventType: 'inventory.operation', module: String(req.baseUrl || ''),
        actorId: req.auditStamp.userId, actorName: req.user.username, actorRole: req.user.role,
        sessionId: req.auditStamp.sessionId, dealerCode, partNumber: String(req.body?.partNumber || '').trim().toUpperCase(),
        scanId: String(req.body?.scanId || req.body?.uniqueScanId || ''),
        message: `${req.method} ${safeRequestUrl(req)}`, timestamp: serverDateTime,
        metadata: { method: req.method, path: safeRequestUrl(req), serverDateTime: serverDateTime.toISOString() } });
    }
    return accessControl.enforceRequestAccess(req, res, next);
  } catch (error) {
    const databaseUnavailable = isDatabaseConnectionError(error);
    console.error('Auth access check failed', {
      url: safeRequestUrl(req),
      databaseUnavailable,
      name: error.name,
      message: error.message
    });
    return res.status(databaseUnavailable ? 503 : 500).json({
      success: false,
      message: databaseUnavailable
        ? 'Database connection is temporarily unavailable. Please retry.'
        : 'Access could not be verified right now. Please retry.'
    });
  }
}

function requireAdmin(req, res, next) {
  if (!req.user || !['admin', 'super_admin'].includes(normalizeRole(req.user.role))) {
    return res.status(403).json({
      success: false,
      message: 'Admin permission required.'
    });
  }
  return next();
}

function requireSuperAdmin(req, res, next) {
  if (!req.user || normalizeRole(req.user.role) !== 'super_admin') {
    return res.status(403).json({ success: false, message: 'Super Admin permission required.' });
  }
  return next();
}

async function protectSuperAdminMutation(actor, targetId, proposed = {}) {
  const target = await User.findById(targetId).lean();
  if (!target) return { target: null };
  const targetIsSuper = normalizeRole(target.role) === 'super_admin';
  const actorIsSuper = normalizeRole(actor?.role) === 'super_admin';
  const nextRole = proposed.role === undefined ? normalizeRole(target.role) : normalizeRole(proposed.role, '');
  if ((targetIsSuper || nextRole === 'super_admin') && !actorIsSuper) {
    const error = new Error('Only a Super Admin may create, change, deactivate, or manage a Super Admin account.'); error.status = 403; throw error;
  }
  const disabling = proposed.active === false || proposed.isActive === false || proposed.approved === false || proposed.delete === true || (targetIsSuper && nextRole !== 'super_admin');
  if (targetIsSuper && disabling) {
    const activeSupers = await User.find({ role: 'super_admin', active: { $ne: false }, isActive: { $ne: false }, approved: { $ne: false } }).lean();
    if (activeSupers.length <= 1) { const error = new Error('The last active Super Admin cannot be deleted, deactivated, or demoted.'); error.status = 400; throw error; }
  }
  return { target };
}

function sessionIsCurrent(claims = {}, user = {}) {
  if (!user.passwordChangedAt || !claims.iat) return true;
  return Number(claims.iat) >= Math.ceil(new Date(user.passwordChangedAt).getTime() / 1000);
}

function matrixAccessError(user, req) {
  const role = normalizeRole(user && user.role);
  if (!user || isAdminRole(role)) return '';
  const base = String(req.baseUrl || '').toLowerCase();
  const path = String(req.path || '/').toLowerCase();
  const method = String(req.method || 'GET').toUpperCase();
  const write = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
  const adminOnly = 'This action is available to Admin users only.';

  if (['/api/admin', '/api/admin-delete', '/api/users', '/api/system', '/api/backup', '/api/audit-backup', '/api/scan-audit', '/api/master-catalogue', '/api/bin-master'].includes(base)) return adminOnly;
  if (base === '/api/dealers') return adminOnly;
  if (base === '/api/audit' && !(method === 'GET' && path === '/active')) return adminOnly;
  // Reconciliation endpoints are individually permission-gated by the
  // access-control matrix. Keep the legacy Admin-only boundary only for
  // dealer-stock mutations outside an explicit upload grant.
  if (base === '/api/dealer-stock') return adminOnly;
  if (base === '/api/devices' || base === '/api/scanner-network' || base === '/api/settings') return adminOnly;

  if (base === '/api/master' || base === '/api/master-parts') {
    if (write) return adminOnly;
    const allowedReads = ['/dealers', '/parts', '/parts/search', '/parts/suggest', '/search', '/suggestions', '/categories', '/parts/categories', '/filters', '/bins'];
    if (!allowedReads.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) return adminOnly;
  }

  if (base === '/api/reports') {
    if (user.permissions?.canViewReports === false) return 'Report access is disabled for this account.';
    const reportPath = path.replace(/\/$/, '');
    // Per-report view/export permissions are enforced by AccessControlService.
    if (write && role !== 'audit_user') return adminOnly;
    if (role === 'mobile_user' && ['excel', 'xlsx', 'csv', 'pdf'].includes(String(req.query?.format || '').toLowerCase())) {
      return 'Report export is not enabled for Mobile Users.';
    }
  }

  if (base === '/api/mobile' && role === 'mobile_user' && path === '/reports/export-excel') {
    return 'Report export is not enabled for Mobile Users.';
  }

  return '';
}

function cleanEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function cleanUsername(value) {
  return String(value || '').trim().toLowerCase();
}

function duplicateEmailLoginError() {
  const error = new Error('This email ID is linked to multiple users. Please use the username.');
  error.status = 400;
  return error;
}

function redactMobileLoginBody(body = {}) {
  const redacted = { ...body };
  ['password', 'pin', 'secret', 'passwordOrPin'].forEach((field) => {
    if (redacted[field] !== undefined && redacted[field] !== '') redacted[field] = '[redacted]';
  });
  return redacted;
}

const MOBILE_LOGIN_DEBUG = process.env.MOBILE_LOGIN_DEBUG === 'true';

function debugMobileLogin(...args) {
  if (MOBILE_LOGIN_DEBUG) console.log(...args);
}

async function findUserByLogin(value) {
  const login = cleanUsername(value);
  if (!login) return null;

  const byUsername = await User.findOne({ username: login });
  if (byUsername) return byUsername;

  const emailMatches = await User.find({ email: login }).limit(2);
  if (emailMatches.length > 1) throw duplicateEmailLoginError();
  if (emailMatches[0]) return emailMatches[0];

  const fallbackFields = ['loginId', 'userId'];
  for (const field of fallbackFields) {
    const match = await User.findOne({ [field]: login });
    if (match) return match;
  }

  return null;
}

function normalizeAccessCode(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const parenMatch = text.match(/\(([^()]+)\)\s*$/);
  const candidate = (parenMatch ? parenMatch[1] : text).trim();
  if (candidate.toLowerCase() === 'all') return 'ALL';
  const exactCode = candidate.match(/^[A-Za-z0-9_-]+$/);
  if (exactCode) return candidate.toUpperCase();
  const codeTokens = candidate.match(/[A-Za-z0-9_-]*\d[A-Za-z0-9_-]*/g);
  return (codeTokens && codeTokens.length ? codeTokens[codeTokens.length - 1] : candidate).trim().toUpperCase();
}

function normalizeDealerAccess(value) {
  const rawItems = Array.isArray(value)
    ? value
    : String(value || '').split(/[,;\n]+/);
  return [...new Set(rawItems.map(normalizeAccessCode).filter(Boolean))];
}

function dealerAccessIncludes(dealerAccess, dealerCode) {
  const requestedDealer = normalizeAccessCode(dealerCode);
  const normalizedAccess = normalizeDealerAccess(dealerAccess);
  return {
    requestedDealer,
    userDealerAccess: normalizedAccess,
    allowed: normalizedAccess.includes('ALL') || normalizedAccess.includes(requestedDealer)
  };
}

async function syncUserDealerMappings(userId, dealerAccess = []) {
  const normalized = normalizeDealerAccess(dealerAccess);
  if (!userId) return normalized;
  const dealerCodes = normalized.filter((code) => code && code !== 'ALL');
  await withDatabaseTransaction(async () => {
    const lockKey = `daksh-user-dealer-mappings:${String(userId)}`;
    await getPrismaClient().$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0)) IS NULL AS locked`;
    const current = await UserDealerMapping.find({ userId, isActive: true }).select('dealerId').lean();
    const currentCodes = new Set(current.map((row) => String(row.dealerId || '').trim().toUpperCase()));
    const removeCodes = [...currentCodes].filter((code) => !dealerCodes.includes(code));
    if (removeCodes.length) {
      await UserDealerMapping.updateMany({ userId, isActive: true, dealerId: { $in: removeCodes } }, { $set: { isActive: false } });
    }
    // Upserts are deliberately sequential inside the per-user lock. Parallel
    // writes to this JSON-backed table can conflict under PostgreSQL SERIALIZABLE.
    for (const dealerCode of dealerCodes) {
      if (currentCodes.has(dealerCode)) continue;
      await UserDealerMapping.findOneAndUpdate(
        { userId, dealerId: dealerCode, auditId: '' },
        { userId, dealerId: dealerCode, auditId: '', isActive: true },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    }
  }, { isolationLevel: 'ReadCommitted' });
  return normalized;
}

async function userDealerAccessCodes(user = {}) {
  const userId = user._id || user.id;
  const legacyAccess = normalizeDealerAccess(user.dealerAccess);
  if (!userId) return legacyAccess;
  const mappings = await UserDealerMapping.find({ userId, isActive: true }).select('dealerId').lean();
  const mappedAccess = normalizeDealerAccess(mappings.map((row) => row.dealerId));
  if (mappedAccess.length) return mappedAccess;
  // Reads are side-effect free. Legacy records continue to use their embedded
  // access list until an administrator explicitly saves the mapping.
  return legacyAccess;
}

async function userDealerAccessCodesByUser(users = []) {
  const usersWithIds = users.filter((user) => user && (user._id || user.id));
  if (!usersWithIds.length) {
    return new Map(users.map((user) => [String(user?._id || user?.id || ''), normalizeDealerAccess(user?.dealerAccess)]));
  }
  const userIds = usersWithIds.map((user) => user._id || user.id);
  const mappings = await UserDealerMapping.find({ userId: { $in: userIds }, isActive: true })
    .select('userId dealerId').lean();
  const mappedByUser = new Map();
  mappings.forEach((row) => {
    const key = String(row.userId || '');
    const codes = mappedByUser.get(key) || [];
    codes.push(row.dealerId);
    mappedByUser.set(key, codes);
  });
  return new Map(users.map((user) => {
    const userId = String(user?._id || user?.id || '');
    const mappedAccess = normalizeDealerAccess(mappedByUser.get(userId) || []);
    // Preserve the legacy embedded access list when no active mappings exist.
    return [userId, mappedAccess.length ? mappedAccess : normalizeDealerAccess(user?.dealerAccess)];
  }));
}

async function activeDealersForUser(user = {}) {
  const access = await userDealerAccessCodes(user);
  const canSeeAll = normalizeRole(user.role) === 'super_admin';
  const filter = {
    dealerCode: { $not: /^SYNC/i },
    dealerName: { $not: /Sync Test/i },
    active: { $ne: false }
  };
  if (!canSeeAll) filter.dealerCode = access.length ? { $in: access } : '__none__';
  const dealers = await Dealer.find(filter).sort({ dealerName: 1, dealerCode: 1 }).lean();
  return dealers.map((dealer) => ({
    id: dealer.dealerCode,
    dealerId: dealer.dealerCode,
    dealerCode: dealer.dealerCode,
    dealerName: dealer.dealerName || dealer.dealerCode,
    currentAuditId: dealer.currentAuditId || '',
    auditId: dealer.currentAuditId || '',
    brand: dealer.brand || '',
    location: dealer.location || ''
  }));
}

function isPermanentCleanupRequest(req = {}) {
  // These Super Admin routes resolve their target by immutable primary key.
  // A dealerId here is not an alias for the dashboard's dealer code.
  return String(req.baseUrl || '').toLowerCase() === '/api/admin-delete'
    && ['/permanent-cleanup/dealers', '/permanent-cleanup/preview', '/permanent-cleanup/execute'].includes(String(req.path || '').toLowerCase());
}

function extractRequestDealer(req) {
  if (isPermanentCleanupRequest(req)) return '';
  const base = String(req.baseUrl || '').toLowerCase();
  if (base === '/api/master' && req.params?.dealerCode) return normalizeAccessCode(req.params.dealerCode);
  if (base === '/api/admin-delete') {
    const explicitDealer = req.body?.dealerCode || req.query?.dealerCode || req.body?.activeDealerId || req.query?.activeDealerId;
    if (explicitDealer) return normalizeAccessCode(explicitDealer);
  }
  const firstScan = Array.isArray(req.body) ? req.body[0] : null;
  let scanIdentity = req.body?.scanIdentity;
  if (typeof scanIdentity === 'string') {
    try { scanIdentity = JSON.parse(scanIdentity); } catch (_error) { scanIdentity = null; }
  }
  const sources = [
    req.query && (req.query.activeDealerId || req.query.dealerId || req.query.dealerCode || req.query.dealer),
    req.body && (req.body.activeDealerId || req.body.dealerId || req.body.dealerCode || req.body.dealer)
      || firstScan && (firstScan.activeDealerId || firstScan.dealerId || firstScan.dealerCode || firstScan.dealer),
    scanIdentity && (scanIdentity.activeDealerId || scanIdentity.dealerId || scanIdentity.dealerCode || scanIdentity.dealer),
    req.params && (req.params.dealerId || req.params.dealerCode)
  ];
  return normalizeAccessCode(sources.find(Boolean) || '');
}

function extractRequestDealerCodes(req = {}) {
  if (isPermanentCleanupRequest(req)) return [];
  const base = String(req.baseUrl || '').toLowerCase();
  if (base === '/api/master' && req.params?.dealerCode) return [normalizeAccessCode(req.params.dealerCode)];
  if (base === '/api/admin-delete') {
    // Admin Delete Manager requests name their target explicitly. Ignore the
    // dashboard's ambient dealer query, which can refer to a different dealer.
    const explicitDealer = req.body?.dealerCode || req.query?.dealerCode || req.body?.activeDealerId || req.query?.activeDealerId;
    return explicitDealer ? [normalizeAccessCode(explicitDealer)] : [];
  }
  const values = [];
  const add = (source) => {
    if (!source || typeof source !== 'object') return;
    ['activeDealerId', 'dealerId', 'dealerCode', 'dealer'].forEach((key) => {
      const code = normalizeAccessCode(source[key]);
      if (code) values.push(code);
    });
  };
  add(req.query);
  add(req.params);
  add(req.body);
  add(req.body?.filters);
  let scanIdentity = req.body?.scanIdentity;
  if (typeof scanIdentity === 'string') {
    try { scanIdentity = JSON.parse(scanIdentity); } catch (_error) { scanIdentity = null; }
  }
  add(scanIdentity);
  const addRows = (rows) => Array.isArray(rows) && rows.forEach(row => {
    add(row);
    let identity = row?.scanIdentity;
    if (typeof identity === 'string') {
      try { identity = JSON.parse(identity); } catch (_) { identity = null; }
    }
    add(identity);
  });
  addRows(req.body);
  ['scans', 'records', 'items', 'inventory'].forEach((key) => addRows(req.body?.[key]));
  return [...new Set(values)];
}

function isDealerScopedRequest(req) {
  const base = String(req.baseUrl || '').toLowerCase();
  const path = String(req.path || '').toLowerCase();
  if (base === '/api/auth' || base === '/api/users') return false;
  if (base === '/api/master' && ['/dealers', '/filters', '/suggestions', '/search'].includes(path)) return false;
  if (base === '/api/dealers' && req.method === 'GET') return false;
  if (base === '/api/bin-transfer' && path === '/dealers' && req.method === 'GET') return false;
  if ((base === '/api/admin-delete' && path === '/dealers') || isPermanentCleanupRequest(req)) return false;
  if (base === '/api/mobile' && req.method === 'GET' && ['/dealers', '/config'].includes(path)) return false;
  return [
    '/api/scans',
    '/api/scan',
    '/api/inventory',
    '/api/reports',
    '/api/report',
    '/api/reconciliation',
    '/api/dealer-stock',
    '/api/bin',
    '/api/bin-master',
    '/api/bin-transfer',
    '/api/devices',
    '/api/qr',
    '/api/sync',
    '/api/mobile',
    '/api/audit-backup',
    '/api/audit',
    '/api/audit-dashboard',
    '/api/local-parts',
    '/api/scan-audit',
    '/api/admin-delete',
    '/api/master-parts',
    '/api/parts',
    '/api/master'
  ].includes(base);
}

function isSuperAdminAuditCompletion(req) {
  return normalizeRole(req.user?.role) === 'super_admin'
    && String(req.baseUrl || '').toLowerCase() === '/api/audit'
    && String(req.method || '').toUpperCase() === 'POST'
    && /^\/[^/]+\/status\/complete$/i.test(String(req.path || ''));
}

async function validateUserDealerAccess(user, dealerCode, resolvedAccess = undefined) {
  const requestedDealer = normalizeAccessCode(dealerCode);
  // Only server-resolved, request-local mappings are passed by requireAuth.
  const userDealerAccess = resolvedAccess === undefined
    ? await userDealerAccessCodes(user)
    : resolvedAccess;
    const isSuperAdmin = normalizeRole(user.role) === 'super_admin';
    const allowed = isSuperAdmin || userDealerAccess.includes(requestedDealer)
    || (requestedDealer !== 'ALL' && userDealerAccess.includes('ALL') && isSuperAdmin);
  return { requestedDealer, userDealerAccess, allowed };
}

function applyRequestDealer(req, dealerCode) {
  const cleanDealer = normalizeAccessCode(dealerCode);
  if (!cleanDealer || cleanDealer === 'ALL') return;
  req.activeDealerId = cleanDealer;
  req.query = req.query || {};
  req.query.activeDealerId = cleanDealer;
  req.query.dealerCode = cleanDealer;
  if (req.query.dealer !== undefined) req.query.dealer = cleanDealer;
  if (req.query.dealerId !== undefined) req.query.dealerId = cleanDealer;
  if (req.body && typeof req.body === 'object' && !(req.body instanceof Buffer)) {
    if (req.body.filters && typeof req.body.filters === 'object') req.body.filters.dealerCode = cleanDealer;
    req.body.activeDealerId = cleanDealer;
    req.body.dealerCode = cleanDealer;
    if (req.body.dealer !== undefined) req.body.dealer = cleanDealer;
    if (req.body.dealerId !== undefined) req.body.dealerId = cleanDealer;
    const applyRows = (rows) => Array.isArray(rows) && rows.forEach((row) => {
      if (!row || typeof row !== 'object') return;
      row.activeDealerId = cleanDealer;
      row.dealerCode = cleanDealer;
      if (row.dealer !== undefined) row.dealer = cleanDealer;
      if (row.dealerId !== undefined) row.dealerId = cleanDealer;
    });
    applyRows(req.body);
    ['scans', 'records', 'items', 'inventory'].forEach((key) => applyRows(req.body[key]));
  }
}

function isBcryptHash(value) {
  return /^\$2[aby]\$\d{2}\$/.test(String(value || ''));
}

function isUserActive(user) {
  return Boolean(user) && user.active !== false && user.isActive !== false;
}

function isUserApproved(user) {
  return Boolean(user) && user.approved !== false;
}

function inactiveMessage() {
  return 'User is blocked/inactive. Please contact administrator.';
}

function unapprovedMessage() {
  return 'Login not approved. Please contact administrator.';
}

function loginRuleError(user, allowedRoles = []) {
  if (!user) return 'Invalid username or password';
  if (!isUserApproved(user)) return unapprovedMessage();
  if (!isUserActive(user)) return inactiveMessage();
  if (allowedRoles.length && !allowedRoles.includes(normalizeRole(user.role))) return 'Role permission does not allow login.';
  return '';
}

function safeLogUser(user) {
  if (!user) return null;
  return {
    username: user.username,
    role: user.role,
    active: user.active !== false,
    isActive: user.isActive !== false,
    approved: user.approved !== false
  };
}

async function compareAndUpgradeSecret(user, input, hashFields) {
  const value = String(input || '');
  if (!value) return false;

  const fields = hashFields.filter(Boolean);
  const canonicalField = fields[0];
  const canonicalStored = canonicalField ? user[canonicalField] : '';
  // Reset flows write the canonical hash first. Once it is a bcrypt hash, do
  // not authenticate against a stale legacy alias and copy that old alias over
  // the reset password after a successful login.
  if (canonicalStored && isBcryptHash(canonicalStored)) {
    return bcrypt.compare(value, canonicalStored);
  }

  const fallbackFields = canonicalStored ? fields.slice(1) : fields;
  for (const field of fallbackFields) {
    const stored = user[field];
    if (!stored) continue;
    const matched = isBcryptHash(stored) ? await bcrypt.compare(value, stored) : stored === value;
    if (!matched) continue;

    const hash = isBcryptHash(stored) ? stored : await bcrypt.hash(value, 10);
    fields.forEach((name) => { user[name] = hash; });
    await user.save();
    return true;
  }

  if (canonicalStored && canonicalStored === value) {
    const hash = await bcrypt.hash(value, 10);
    fields.forEach((field) => {
      user[field] = hash;
    });
    await user.save();
    return true;
  }

  return false;
}

function cleanPublicUser(user) {
  const role = normalizeRole(user.role);
  return {
    id: user._id,
    username: user.username || '',
    email: user.email || '',
    name: user.name || '',
    mobileNumber: user.mobileNumber || '',
    role,
    roleName: roleDisplayName(role),
    responsibility: user.responsibility || '',
    dealerAccess: normalizeDealerAccess(user.dealerAccess),
    permissions: user.permissions || {},
    active: user.isActive !== undefined ? user.isActive !== false : user.active !== false,
    isActive: user.isActive !== undefined ? user.isActive !== false : user.active !== false,
    approved: user.approved !== false,
    forcePasswordChange: user.forcePasswordChange === true,
    approvedBy: user.approvedBy || '',
    approvedAt: user.approvedAt || null,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    hasPin: Boolean(user.pinHash || user.pin),
    hasPassword: Boolean(user.passwordHash || user.password)
  };
}

async function createUserFromPayload(payload, defaults = {}) {
  const username = cleanUsername(payload.username);
  const email = cleanEmail(payload.email);
  const name = String(payload.name || payload.fullName || username || 'Audit User').trim();
  const role = normalizeRole(payload.role || defaults.role || 'audit_user');
  const dealerAccess = normalizeDealerAccess(payload.dealerAccess);
  const password = String(payload.password || '');
  const pin = String(payload.pin || '').trim();

  if (!username) throw new Error('Username is required');
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Registered email address is required');
  if (pin && !/^\d{4}$/.test(pin)) throw new Error('PIN must be exactly 4 digits');
  if (['audit_user', 'mobile_user'].includes(role) && (!dealerAccess.length || dealerAccess.includes('ALL'))) {
    throw new Error(`${roleDisplayName(role)}s must be assigned to at least one specific dealer.`);
  }
  if (isAdminRole(role) && !password) throw new Error('Admin users require a password');
  if (['audit_user', 'mobile_user'].includes(role) && !pin && !password) throw new Error('Audit and Mobile users require a password or 4-digit PIN');

  const duplicate = await User.findOne({ username }).lean();
  if (duplicate) throw new Error('Username already exists');

  const userPayload = {
    username,
    name,
    mobileNumber: String(payload.mobileNumber || payload.mobile || '').trim(),
    role,
    responsibility: String(payload.responsibility || '').trim(),
    dealerAccess,
    permissions: normalizePermissions(payload.permissions || payload),
    active: defaults.active !== undefined ? defaults.active : true,
    isActive: defaults.active !== undefined ? defaults.active : true,
    approved: defaults.approved !== undefined ? defaults.approved : false,
    approvedBy: defaults.approvedBy || '',
    approvedAt: defaults.approved ? new Date() : undefined
  };
  userPayload.email = email;

  const user = new User(userPayload);

  if (password) {
    const hash = await bcrypt.hash(password, 10);
    user.passwordHash = hash;
    user.password = hash;
  }
  if (pin) {
    const hash = await bcrypt.hash(pin, 10);
    user.pinHash = hash;
    user.pin = hash;
  }
  if (!user.passwordHash && !user.pinHash && !user.password && !user.pin) throw new Error('Password or 4-digit PIN is required');

  await user.save();
  await syncUserDealerMappings(user._id, user.dealerAccess);
  return user;
}

function normalizePermissions(payload = {}) {
  const defaults = {
    canScanInward: true,
    canScanOutward: true,
    canScanFitted: true,
    canScanDamage: true,
    canVerifyParts: true,
    canViewReports: true,
    canDeleteScanData: false,
    canExportExcel: false,
    canManageUsers: false
  };
  Object.keys(defaults).forEach((key) => {
    if (payload[key] !== undefined) defaults[key] = payload[key] === true || payload[key] === 'true' || payload[key] === 'on';
  });
  return defaults;
}

function recordRejectedLogin(req, res) {
  res.once('finish', () => {
    if (res.statusCode < 400) return;
    authSessions.audit('auth.login.failed', null, req, { message: `Login denied (${res.statusCode}).` }).catch(error => {
      console.error('Failed login audit write failed:', error.message);
    });
  });
}

router.post('/login', async (req, res, next) => {
  recordRejectedLogin(req, res);
  try {
    const username = cleanUsername(req.body.username || req.body.userId || req.body.login || req.body.email);
    const password = String(req.body.password || req.body.passwordOrPin || '');

    const pin = String(req.body.pin || req.body.passwordOrPin || '').trim();
    const user = await findUserByLogin(username);

    const ruleError = loginRuleError(user, ['super_admin', 'admin', 'audit_user', 'mobile_user']);
    if (ruleError) return res.status(401).json({ success: false, message: ruleError });

    let valid = false;
    const role = normalizeRole(user.role);
    if (isAdminRole(role)) {
      valid = await compareAndUpgradeSecret(user, password, ['passwordHash', 'password']);
    } else if (role === 'audit_user') {
      const secret = pin || password;
      valid = await compareAndUpgradeSecret(user, secret, ['pinHash', 'pin']);
      if (!valid && password) {
        valid = await compareAndUpgradeSecret(user, password, ['passwordHash', 'password']);
      }
    } else {
      valid = await compareAndUpgradeSecret(user, password, ['passwordHash', 'password']);
      if (!valid && pin) valid = await compareAndUpgradeSecret(user, pin, ['pinHash', 'pin']);
    }

    if (!valid) {
      return res.status(401).json({ success: false, message: 'Invalid username or password' });
    }

    const dealerAccess = await userDealerAccessCodes(user);
    const assignedDealers = await activeDealersForUser(user);
    const session = await authSessions.start(user, req, assignedDealers.length === 1 ? assignedDealers[0].dealerCode : '');
    const token = signToken(user, session.sessionId);
    setAuthCookie(res, req, token);
    return res.json({
      success: true,
      token,
      user: { ...publicUser(user), dealerAccess },
      assignedDealers,
      activeDealers: assignedDealers,
      needsDealerSelection: role !== 'super_admin' && assignedDealers.length > 1,
      activeDealerId: role !== 'super_admin' && assignedDealers.length === 1 ? assignedDealers[0].dealerCode : ''
    });
  } catch (error) {
    if (isDatabaseConnectionError(error)) return next(error);
    return res.status(error.status || 500).json({ success: false, code: error.code, message: error.message,
      deviceType: error.deviceType, sessionStatus: error.sessionStatus });
  }
});

// Let an account holder release their own single-device session from the
// browser login page when the original device is no longer available. A
// fresh password or PIN is required; the request cannot target another user.
router.post('/logout-active-session', async (req, res, next) => {
  try {
    const username = cleanUsername(req.body?.username || req.body?.userId || req.body?.login || req.body?.email);
    const secret = String(req.body?.password || req.body?.pin || req.body?.passwordOrPin || '');
    const user = await findUserByLogin(username);
    const ruleError = loginRuleError(user, ['super_admin', 'admin', 'audit_user', 'mobile_user']);
    if (ruleError) return res.status(401).json({ success: false, message: 'Invalid username or password' });

    const role = normalizeRole(user.role);
    let valid = false;
    if (isAdminRole(role)) {
      valid = await compareAndUpgradeSecret(user, secret, ['passwordHash', 'password']);
    } else if (role === 'audit_user') {
      valid = await compareAndUpgradeSecret(user, secret, ['pinHash', 'pin']);
      if (!valid) valid = await compareAndUpgradeSecret(user, secret, ['passwordHash', 'password']);
    } else {
      valid = await compareAndUpgradeSecret(user, secret, ['passwordHash', 'password']);
      if (!valid) valid = await compareAndUpgradeSecret(user, secret, ['pinHash', 'pin']);
    }
    if (!valid) return res.status(401).json({ success: false, message: 'Invalid username or password' });
    if (!user.activeSessionId) return res.json({ success: true, ended: false, message: 'There is no active session to log out.' });

    const ended = await authSessions.end(user._id, user.activeSessionId, req, 'auth.logout', 'Account holder ended the active session from the local login page.');
    if (!ended) return res.status(409).json({ success: false, message: 'The active session changed. Please try logging in again.' });
    return res.json({ success: true, ended: true, message: 'The active session was logged out. You can now log in here.' });
  } catch (error) {
    if (isDatabaseConnectionError(error)) return next(error);
    return res.status(error.status || 500).json({ success: false, message: error.message || 'Could not log out the active session.' });
  }
});

async function mobileLoginHandler(req, res, next) {
  recordRejectedLogin(req, res);
  try {
    debugMobileLogin('MOBILE_LOGIN_PAYLOAD', redactMobileLoginBody(req.body));
    let dealerCode = normalizeAccessCode(req.body.dealerCode || req.body.activeDealerId || req.body.dealer || req.body.selectedDealerCode);
    const login = cleanUsername(req.body.login || req.body.username || req.body.userId || req.body.email || req.body.loginId);
    const secret = String(req.body.passwordOrPin || req.body.secret || req.body.password || req.body.pin || '').trim();
    debugMobileLogin('LOGIN_VALUE', login);
    debugMobileLogin('DEALER_CODE', dealerCode);
    if (!login) return res.status(404).json({ success: false, message: 'User not found' });
    if (!secret) return res.status(401).json({ success: false, message: 'Password/PIN incorrect' });

    const user = await findUserByLogin(login);
    debugMobileLogin('USER_FOUND', user ? user.username : null);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    debugMobileLogin('APPROVED', user?.approved);
    if (!isUserApproved(user)) return res.status(403).json({ success: false, message: 'User not approved' });
    debugMobileLogin('ACTIVE', user?.active);
    if (!isUserActive(user)) return res.status(403).json({ success: false, message: 'User inactive' });

    const dealerAccess = await userDealerAccessCodes(user);
    debugMobileLogin('DEALER_ACCESS', dealerAccess);
    // Mobile users should never have to type a dealer code. Resolve their
    // single assignment first; when several are assigned, use the active
    // audit on this Daksh server if it is one of their assignments.
    if (!dealerCode) {
      const assigned = await activeDealersForUser(user);
      const activeAudit = await getActiveAudit().catch(() => null);
      const activeCode = normalizeAccessCode(activeAudit?.dealerCode);
      dealerCode = assigned.find((dealer) => dealer.dealerCode === activeCode)?.dealerCode
        || (assigned.length === 1 ? assigned[0].dealerCode : '');
      if (!dealerCode) {
        return res.status(403).json({ success: false, message: 'No assigned dealer is active for this user on this server.' });
      }
    }
    const accessCheck = await validateUserDealerAccess(user, dealerCode);
    if (!accessCheck.allowed) {
      return res.status(403).json({
        success: false,
        message: 'User does not have access to this dealer',
        requestedDealer: accessCheck.requestedDealer,
        userDealerAccess: accessCheck.userDealerAccess
      });
    }

    let passwordMatch = await compareAndUpgradeSecret(user, secret, ['passwordHash', 'password']);
    let pinMatch = false;
    if (!passwordMatch) pinMatch = await compareAndUpgradeSecret(user, secret, ['pinHash', 'pin']);
    debugMobileLogin('PASSWORD_MATCH', passwordMatch);
    debugMobileLogin('PIN_MATCH', pinMatch);
    if (!passwordMatch && !pinMatch) return res.status(401).json({ success: false, message: 'Password/PIN incorrect' });

    // The user has proved their identity to this local Daksh server. Approve
    // the exact phone ID at login so APK reinstalls/new IDs never get stuck in
    // a separate approval loop.
    const mobileDeviceId = String(req.body.deviceId || '').trim();
    if (mobileDeviceId) {
      await Device.findOneAndUpdate(
        { deviceId: mobileDeviceId },
        {
          deviceId: mobileDeviceId,
          deviceName: 'Daksh Android Scanner',
          deviceType: 'mobile',
          dealerCode,
          approved: true,
          status: 'online',
          lastSeen: new Date(),
          approvedAt: new Date(),
          approvedBy: user.username || login
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
      req.io?.emit('devices:update');
    }

    const [assignedDealers, activeAudit, dealer] = await Promise.all([
      activeDealersForUser(user),
      getActiveAudit({ dealerCode: accessCheck.requestedDealer }).catch(() => null),
      Dealer.findOne({ dealerCode: accessCheck.requestedDealer }).lean()
    ]);

    debugMobileLogin('LOGIN_SUCCESS', {
      username: user.username,
      dealerCode: accessCheck.requestedDealer,
      auditId: activeAudit ? activeAudit.auditId : ''
    });

    const session = await authSessions.start(user, req, accessCheck.requestedDealer);
    return res.json({
      success: true,
      message: 'Login successful',
      token: signMobileToken(user, session.sessionId),
      user: { ...publicUser(user), dealerAccess },
      dealerCode: accessCheck.requestedDealer,
      activeDealerId: accessCheck.requestedDealer,
      dealerName: dealer?.dealerName || '',
      auditId: activeAudit ? activeAudit.auditId : '',
      activeAudit: activeAudit ? publicAudit(activeAudit) : null,
      assignedDealers,
      activeDealers: assignedDealers
    });
  } catch (error) {
    if (isDatabaseConnectionError(error)) return next(error);
    return res.status(error.status || 500).json({ success: false, code: error.code, message: error.message,
      deviceType: error.deviceType, sessionStatus: error.sessionStatus });
  }
}

router.post('/mobile-login', mobileLoginHandler);

router.post('/pin-login', async (req, res, next) => {
  recordRejectedLogin(req, res);
  try {
    const pin = String(req.body.pin || '').trim();
    const dealerCode = normalizeAccessCode(req.body.dealerCode);
    const username = cleanUsername(req.body.username || req.body.userId || req.body.login || req.body.email);
    if (!dealerCode) return res.status(400).json({ success: false, message: 'Dealer code is required' });
    if (!/^\d{4}$/.test(pin)) {
      return res.status(400).json({ success: false, message: 'Enter a valid 4-digit PIN' });
    }
    if (!username) return res.status(400).json({ success: false, message: 'Username is required for PIN login' });

    const user = await findUserByLogin(username);
    const ruleError = loginRuleError(user, ['audit_user', 'mobile_user']);
    if (ruleError) return res.status(401).json({ success: false, message: ruleError });
    const accessCheck = await validateUserDealerAccess(user, dealerCode);
    if (!accessCheck.userDealerAccess.length || !accessCheck.allowed) {
      return res.status(403).json({
        success: false,
        error: 'Dealer access not assigned',
        message: 'Dealer access not assigned',
        requestedDealer: accessCheck.requestedDealer,
        userDealerAccess: accessCheck.userDealerAccess
      });
    }
    if (!user.pinHash && !user.pin) return res.status(400).json({ success: false, message: 'PIN login is not enabled for this user' });
    const valid = await compareAndUpgradeSecret(user, pin, ['pinHash', 'pin']);
    if (valid) {
      const dealerAccess = await userDealerAccessCodes(user);
      const assignedDealers = await activeDealersForUser(user);
      const session = await authSessions.start(user, req, accessCheck.requestedDealer);
      const token = signToken(user, session.sessionId);
      setAuthCookie(res, req, token);
      return res.json({
        success: true,
        token,
        user: { ...publicUser(user), dealerAccess },
        dealerCode: accessCheck.requestedDealer,
        activeDealerId: accessCheck.requestedDealer,
        assignedDealers,
        activeDealers: assignedDealers
      });
    }

    return res.status(401).json({ success: false, message: 'Invalid staff PIN' });
  } catch (error) {
    if (isDatabaseConnectionError(error)) return next(error);
    return res.status(error.status || 500).json({ success: false, code: error.code, message: error.message,
      deviceType: error.deviceType, sessionStatus: error.sessionStatus });
  }
});

router.post('/logout', async (req, res) => {
  try {
    const authorization = String(req.headers.authorization || '');
    // pagehide/sendBeacon requests can outlive the browser's cookie context.
    // Accept the current bearer token in the JSON body so a closed browser
    // reliably ends its server-side single-device session.
    const beaconToken = String(req.body?.token || '').trim();
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7)
      : readCookie(req, AUTH_COOKIE_NAME) || beaconToken;
    if (token) {
      const claims = jwt.verify(token, JWT_SECRET);
      if (req.body?.browserCloseNotice === true) {
        await authSessions.browserCloseNotice(claims.id, claims.sid, req);
        return res.json({ success: true, noticeReceived: true });
      }
      clearCache({ tags: [`dashboard-user:${String(claims.id || '')}`, `report-user:${String(claims.id || '')}`], clearInFlight: true });
      await authSessions.end(claims.id, claims.sid, req);
    }
    clearAuthCookie(res, req);
    return res.json({ success: true });
  } catch (error) {
    if (['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError'].includes(error.name)) {
      clearAuthCookie(res, req);
      return res.json({ success: true });
    }
    return res.status(503).json({ success: false, message: 'Logout could not be recorded. Please retry.' });
  }
});

router.post('/heartbeat', requireAuth, async (req, res) => {
  try {
    const settings = await authSessions.getSettings();
    const tokenNearExpiry = Number(req.authTokenExpiresAt || 0)
      <= Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;
    return res.json({
      success: true,
      // Refresh older APK bearer tokens while the user is still active so a
      // mobile session cannot end at its former 30-day token deadline.
      ...(tokenNearExpiry
        ? { token: signToken({ ...req.user, _id: req.user.id }, req.user.sessionId) }
        : {}),
      heartbeatIntervalSeconds: settings.heartbeatIntervalSeconds,
      activityMonitoringEnabled: settings.activityMonitoringEnabled,
      serverTime: new Date().toISOString()
    });
  } catch (error) {
    return res.status(503).json({ success: false, message: 'Session heartbeat could not be recorded.' });
  }
});

router.post('/force-logout', requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = String(req.body.userId || '').trim();
    const reason = String(req.body.reason || '').trim();
    if (!userId || !reason) return res.status(400).json({ success: false, message: 'User ID and reason are required.' });
    const target = await User.findOne({ _id: userId }).lean();
    if (!target) return res.status(404).json({ success: false, message: 'User not found.' });
    if (!authSessions.canForceLogoutRole(req.user.role, target.role)) {
      return res.status(403).json({ success: false, message: 'Admins cannot terminate a Super Admin session.' });
    }
    if (normalizeRole(req.user.role) === 'admin' && String(req.user.id || req.user._id || '') === String(target._id || target.id || '')) {
      return res.status(403).json({ success: false, message: 'Admins cannot terminate their own session here.' });
    }
    const ended = await authSessions.end(userId, target.activeSessionId, req, 'auth.force_logout', reason);
    return res.json({ success: true, ended, message: ended ? 'Active session ended.' : 'User has no active session.' });
  } catch (error) { return res.status(500).json({ success: false, message: error.message }); }
});

router.get('/me', requireAuth, async (req, res) => {
  try {
    const assignedDealers = await activeDealersForUser(req.user);
    // Reconcile a validated bearer session with page navigation's HttpOnly
    // cookie (for example when returning to the login entry through Back).
    const authorization = String(req.headers.authorization || '');
    if (authorization.startsWith('Bearer ')) setAuthCookie(res, req, authorization.slice(7));
    res.json({
      success: true,
      user: req.user,
      assignedDealers,
      activeDealers: assignedDealers,
      activeDealerId: req.activeDealerId || ''
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/effective-access', requireAuth, async (req, res) => {
  try {
    const policy = await accessControl.loadPolicy();
    return res.json({ success: true, effective: accessControl.effectiveAccess(policy, req.user) });
  } catch (error) {
    return res.status(503).json({ success: false, message: 'Effective access is temporarily unavailable.' });
  }
});

router.post('/register', async (req, res) => {
  try {
    const user = await createUserFromPayload(req.body, {
      role: 'audit_user',
      active: false,
      approved: false
    });
    res.status(201).json({
      success: true,
      message: 'User request created. Admin approval is required before login.',
      user: cleanPublicUser(user)
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

async function requestPasswordReset(req, res) {
  try {
    const result = await authenticationRecovery.start({
      email: req.body.email || req.body.identifier || req.body.usernameOrEmail || '',
      username: req.body.username || '',
      purpose: req.body.purpose || 'password'
    }, req);
    return res.status(result.status || 200).json(result);
  } catch (error) {
    console.error('Password reset request failed:', error.message);
    return res.status(503).json({ success: false, message: 'Unable to process the password reset request at this time. Please try again.' });
  }
}

router.post('/request-password-reset', requestPasswordReset);
router.post('/forgot-password', requestPasswordReset);
router.post('/send-otp', requestPasswordReset);

router.post('/reset-password', async (req, res) => {
  try {
    const newPassword = req.body.newPassword || req.body.password;
    if (String(req.body.confirmPassword || '') !== String(newPassword || '')) {
      return res.status(400).json({ success: false, message: 'New password and confirmation must match.' });
    }
    const result = await passwordReset.completeReset(req.body.token, newPassword, req);
    return res.status(result.status || 200).json({ success: result.ok, message: result.message });
  } catch (error) {
    console.error('Password reset completion failed:', error.message);
    return res.status(503).json({ success: false, message: 'Unable to reset the password at this time. Please try again.' });
  }
});

router.get('/recovery/questions', requireAuth, (_req, res) => {
  return res.json({ success: true, questions: authenticationRecovery.QUESTIONS });
});

router.get('/recovery/security-question', requireAuth, async (req, res) => {
  try {
    const setting = String(req.user.role).toLowerCase() === 'super_admin'
      ? await require('../models/RecoverySettings').findOne({ settingKey: 'shared' }).lean()
      : await User.findById(req.user.id).lean();
    return res.json({ success: true, configured: Boolean(setting?.questionKey && setting?.answerHash), questionKey: setting?.questionKey || '' });
  } catch (_) {
    return res.status(503).json({ success: false, message: 'Unable to load recovery settings right now.' });
  }
});

router.put('/recovery/security-question', requireAuth, async (req, res) => {
  try {
    if (String(req.user.role).toLowerCase() !== 'super_admin') return res.status(403).json({ success: false, message: 'Only the Super Admin can manage the shared recovery question.' });
    const result = await authenticationRecovery.setSecurityQuestion(req.user, req.body.questionKey, req.body.answer, req);
    return res.status(result.status || 200).json(result);
  } catch (error) {
    console.error('Security question update failed:', error.code || error.name || 'Unknown error');
    return res.status(503).json({ success: false, message: 'Unable to save the recovery question right now. Please try again.' });
  }
});

router.post('/recovery/start', async (req, res) => {
  try {
    const result = await authenticationRecovery.start(req.body || {}, req);
    return res.status(result.status || 200).json(result);
  } catch (error) {
    console.error('Recovery start failed:', error.message);
    return res.status(503).json({ success: false, message: 'Recovery is temporarily unavailable. Please try again.' });
  }
});

router.post('/recovery/username/start', async (req, res) => {
  try {
    const result = await authenticationRecovery.startUsername(req);
    return res.status(result.status || 200).json(result);
  } catch (error) {
    console.error('Username recovery start failed:', error.message);
    return res.status(503).json({ success: false, message: 'Username recovery is temporarily unavailable. Please try again.' });
  }
});

router.post('/recovery/password/start', async (req, res) => {
  try {
    const result = await authenticationRecovery.startPassword(req);
    return res.status(result.status || 200).json(result);
  } catch (error) {
    console.error('Password recovery start failed:', error.message);
    return res.status(503).json({ success: false, message: 'Password recovery is temporarily unavailable. Please try again.' });
  }
});

router.post('/recovery/verify-email', async (req, res) => {
  try {
    const result = await authenticationRecovery.verifyEmail(req.body || {}, req);
    return res.status(result.status || 200).json(result);
  } catch (error) {
    console.error('Recovery email verification failed:', error.message);
    return res.status(503).json({ success: false, message: 'Recovery is temporarily unavailable. Please try again.' });
  }
});

router.post('/recovery/verify-answer', async (req, res) => {
  try {
    const result = await authenticationRecovery.verifyAnswer(req.body || {}, req);
    return res.status(result.status || 200).json(result);
  } catch (error) {
    console.error('Recovery answer verification failed:', error.message);
    return res.status(503).json({ success: false, message: 'Recovery is temporarily unavailable. Please try again.' });
  }
});

router.post('/recovery/complete', async (req, res) => {
  try {
    const result = await authenticationRecovery.complete(req.body || {}, req);
    return res.status(result.status || 200).json(result);
  } catch (error) {
    console.error('Recovery completion failed:', error.message);
    return res.status(503).json({ success: false, message: 'Unable to reset the password right now. Please try again.' });
  }
});

router.get('/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    const users = await User.find({}).sort({ approved: 1, createdAt: -1 }).lean();
    const cleaned = await Promise.all(users.map(async (user) => ({
      ...cleanPublicUser(user),
      dealerAccess: await userDealerAccessCodes(user)
    })));
    res.json({ success: true, users: cleaned });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post(['/users', '/users/create'], requireAuth, requireAdmin, async (req, res) => {
  try {
    if (normalizeRole(req.user.role) !== 'super_admin' && normalizeRole(req.body.role, '') === 'super_admin') return res.status(403).json({ success: false, message: 'Only a Super Admin may create a Super Admin account.' });
    const approved = req.body.approved !== false && req.body.approved !== 'false';
    const user = await createUserFromPayload(req.body, {
      role: req.body.role || 'audit_user',
      active: req.body.active !== false && req.body.active !== 'false',
      approved,
      approvedBy: req.user.username || req.user.name || 'admin'
    });
    const dealerAccess = await userDealerAccessCodes(user);
    res.status(201).json({ success: true, user: { ...cleanPublicUser(user), dealerAccess } });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.post('/users/:id/approve', requireAuth, requireAdmin, async (req, res) => {
  try {
    await protectSuperAdminMutation(req.user, req.params.id, { active: true, isActive: true, approved: true });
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
    res.json({ success: true, user: cleanPublicUser(user) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.put('/users/:id/approve', requireAuth, requireAdmin, async (req, res) => {
  try {
    await protectSuperAdminMutation(req.user, req.params.id, { active: true, isActive: true, approved: true });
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
    res.json({ success: true, user: cleanPublicUser(user) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.put('/users/:id/block', requireAuth, requireAdmin, async (req, res) => {
  try {
    const active = req.body.active === true || req.body.active === 'true';
    const user = await User.findByIdAndUpdate(req.params.id, { active, isActive: active }, { new: true });
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    res.json({ success: true, user: cleanPublicUser(user) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.put('/users/:id/role', requireAuth, requireAdmin, async (req, res) => {
  try {
    const role = ROLES.includes(normalizeRole(req.body.role, '')) ? normalizeRole(req.body.role, '') : '';
    if (!role) return res.status(400).json({ success: false, message: 'Valid role is required' });
    await protectSuperAdminMutation(req.user, req.params.id, { role });
    const currentUser = await User.findById(req.params.id).lean();
    if (!currentUser) return res.status(404).json({ success: false, message: 'User not found' });
    if (role === 'audit_user') {
      const access = await userDealerAccessCodes(currentUser);
      if (!access.length || access.includes('ALL')) return res.status(400).json({ success: false, message: 'Assign this user to a specific dealer before changing the role to Audit User.' });
    }
    const user = await User.findByIdAndUpdate(req.params.id, { role }, { new: true });
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    res.json({ success: true, user: cleanPublicUser(user) });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.post('/users/:id/status', requireAuth, requireAdmin, async (req, res) => {
  try {
    const update = {};
    if (req.body.active !== undefined || req.body.isActive !== undefined) {
      const active = req.body.active !== undefined ? req.body.active : req.body.isActive;
      update.active = active === true || active === 'true';
      update.isActive = update.active;
    }
    if (req.body.approved !== undefined) update.approved = req.body.approved === true || req.body.approved === 'true';
    await protectSuperAdminMutation(req.user, req.params.id, update);
    const user = await User.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    res.json({ success: true, user: cleanPublicUser(user) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/users/:id/email', requireAuth, requireAdmin, async (req, res) => {
  try {
    const email = cleanEmail(req.body.email);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: 'Valid email ID is required' });
    }
    const user = await User.findByIdAndUpdate(req.params.id, { email }, { new: true, runValidators: true });
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    res.json({ success: true, user: cleanPublicUser(user) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/users/:id/reset-password', requireAuth, requireAdmin, async (req, res) => {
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
    await protectSuperAdminMutation(req.user, req.params.id, {});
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
    if (password && process.env.AUTH_PERF_LOGS === 'true') console.info('[PASSWORD_UPDATE_PERF]', JSON.stringify({
      durationMs: Date.now() - perfStartedAt, status: 'committed', method: 'administrator'
    }));
    res.json({
      success: true,
      user: cleanPublicUser(user),
      message: password && pin ? 'Password and PIN reset by admin' : password ? 'Password reset by admin' : 'PIN reset by admin'
    });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.post('/users/:id/send-reset', requireAuth, requireAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    await protectSuperAdminMutation(req.user, req.params.id, {});
    const result = await passwordReset.requestReset(user.username, req, { admin: true });
    res.status(result.limited ? 429 : 200).json({ success: !result.limited && result.sent, message: result.message });
  } catch (error) {
    console.error('Admin password reset request failed:', error.message);
    res.status(error.status || 503).json({ success: false, message: error.status ? error.message : passwordReset.MAIL_ERROR });
  }
});

async function migrateLegacyUserRoles() {
  const users = await User.find({}).lean();
  let migrated = 0;
  for (const user of users) {
    const normalized = normalizeRole(user.role);
    if (String(user.role || '').trim().toLowerCase() === normalized) continue;
    await User.updateOne({ _id: user._id }, { $set: { role: normalized } });
    migrated += 1;
  }
  return { scanned: users.length, migrated };
}

module.exports = router;
module.exports.optionalAuth = optionalAuth;
module.exports.requireAuth = requireAuth;
module.exports.requireAdmin = requireAdmin;
module.exports.requireSuperAdmin = requireSuperAdmin;
module.exports.matrixAccessError = matrixAccessError;
module.exports.cleanPublicUser = cleanPublicUser;
module.exports.createUserFromPayload = createUserFromPayload;
module.exports.cleanUsername = cleanUsername;
module.exports.normalizePermissions = normalizePermissions;
module.exports.normalizeAccessCode = normalizeAccessCode;
module.exports.normalizeDealerAccess = normalizeDealerAccess;
module.exports.dealerAccessIncludes = dealerAccessIncludes;
module.exports.syncUserDealerMappings = syncUserDealerMappings;
module.exports.userDealerAccessCodes = userDealerAccessCodes;
module.exports.userDealerAccessCodesByUser = userDealerAccessCodesByUser;
module.exports.activeDealersForUser = activeDealersForUser;
module.exports.extractRequestDealer = extractRequestDealer;
module.exports.extractRequestDealerCodes = extractRequestDealerCodes;
module.exports.applyRequestDealer = applyRequestDealer;
module.exports.validateUserDealerAccess = validateUserDealerAccess;
module.exports.mobileLoginHandler = mobileLoginHandler;
module.exports.publicUser = publicUser;
module.exports.requirePageAuth = requirePageAuth;
module.exports.authenticateSocket = authenticateSocket;
module.exports.setAuthCookie = setAuthCookie;
module.exports.clearAuthCookie = clearAuthCookie;
module.exports.ROLES = ROLES;
module.exports.LEGACY_ROLE_MAP = LEGACY_ROLE_MAP;
module.exports.normalizeRole = normalizeRole;
module.exports.isAdminRole = isAdminRole;
module.exports.canSeeAllDealers = canSeeAllDealers;
module.exports.roleDisplayName = roleDisplayName;
module.exports.migrateLegacyUserRoles = migrateLegacyUserRoles;
module.exports.protectSuperAdminMutation = protectSuperAdminMutation;
