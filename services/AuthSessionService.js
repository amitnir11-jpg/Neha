const crypto = require('crypto');
const User = require('../models/User');
const Setting = require('../models/Setting');
const AuditLog = require('../models/AuditLog');
const prismaService = require('./prisma');
const { withDatabaseTransaction } = prismaService;

const SESSION_SETTINGS_KEY = 'auth-session-management';
const DEFAULT_SESSION_SETTINGS = {
  automaticRecoveryEnabled: true,
  heartbeatIntervalSeconds: 15,
  // Retain authenticated sessions until explicit logout or administrative
  // revocation. This value remains in settings for compatibility with older
  // clients, but is no longer an automatic logout timer.
  sessionExpiryTimeoutSeconds: 315360000,
  activityMonitoringEnabled: true
};
const SETTINGS_CACHE_TTL_MS = 5000;
const clean = value => String(value || '').trim();
let sessionSettingsCache = null;
let sessionSettingsRead = null;
let sessionSettingsReadAt = 0;
let sessionSettingsRevision = 0;

function boundedInteger(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value === undefined || value === null || value === '' ? fallback : value), 10);
  return Math.max(min, Math.min(max, Number.isFinite(parsed) ? parsed : fallback));
}

function normalizeSessionSettings(input = {}) {
  const source = input && typeof input === 'object'
    ? (input.data && typeof input.data === 'object' ? { ...input.data, ...input } : input)
    : {};
  const heartbeatIntervalSeconds = boundedInteger(source.heartbeatIntervalSeconds, DEFAULT_SESSION_SETTINGS.heartbeatIntervalSeconds, 5, 60);
  return {
    automaticRecoveryEnabled: true,
    heartbeatIntervalSeconds,
    sessionExpiryTimeoutSeconds: boundedInteger(
      source.sessionExpiryTimeoutSeconds,
      DEFAULT_SESSION_SETTINGS.sessionExpiryTimeoutSeconds,
      Math.max(30, heartbeatIntervalSeconds * 2),
      3600
    ),
    activityMonitoringEnabled: true
  };
}

async function getSettings(options = {}) {
  const force = options.force === true;
  if (sessionSettingsRead) return { ...(await sessionSettingsRead) };
  if (!force && sessionSettingsCache && Date.now() - sessionSettingsReadAt < SETTINGS_CACHE_TTL_MS) {
    return { ...sessionSettingsCache };
  }
  const revision = sessionSettingsRevision;
  const reading = (async () => {
    const record = await Setting.findOne({ key: SESSION_SETTINGS_KEY }).lean();
    const settings = record
      ? normalizeSessionSettings(record)
      : { ...DEFAULT_SESSION_SETTINGS };
    if (revision === sessionSettingsRevision) {
      sessionSettingsCache = settings;
      sessionSettingsReadAt = Date.now();
    }
    return { ...settings };
  })();
  sessionSettingsRead = reading;
  try {
    return { ...(await reading) };
  } finally {
    if (sessionSettingsRead === reading) sessionSettingsRead = null;
  }
}

async function saveSettings(input = {}, updatedBy = '') {
  const payload = normalizeSessionSettings(input);
  sessionSettingsRevision += 1;
  const updated = await Setting.findOneAndUpdate(
    { key: SESSION_SETTINGS_KEY },
    {
      $set: {
        key: SESSION_SETTINGS_KEY,
        ...payload,
        updatedBy: clean(updatedBy)
      }
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  ).lean();
  sessionSettingsCache = normalizeSessionSettings(updated || payload);
  sessionSettingsReadAt = Date.now();
  return { ...sessionSettingsCache };
}

function timeoutMs(settings = DEFAULT_SESSION_SETTINGS) {
  const timeoutSeconds = Number(settings?.sessionExpiryTimeoutSeconds);
  return (Number.isFinite(timeoutSeconds) ? Math.max(30, Math.min(3600, timeoutSeconds)) : 3600) * 1000;
}

function deviceType(req = {}) {
  const agent = clean(req.headers?.['user-agent']).toLowerCase();
  const id = clean(req.body?.deviceId).toUpperCase();
  if (/^(ANDROID|APK|MOB)-/.test(id) || /android|dart|flutter/.test(agent)) return 'Android APK';
  if (/windows/.test(agent)) return 'Windows PC';
  if (/iphone|ipad|mobile/.test(agent)) return 'Mobile Web';
  return 'Web Browser';
}

function current(user, sid, now = Date.now(), inactivityTimeoutMs = DEFAULT_SESSION_SETTINGS.sessionExpiryTimeoutSeconds * 1000) {
  const last = new Date(user?.activeSessionLastActivityAt || 0).getTime();
  return Boolean(sid && user?.activeSessionId === sid && Number.isFinite(last) && now - last < inactivityTimeoutMs);
}

function sessionInfo(user = {}, settings = DEFAULT_SESSION_SETTINGS, now = Date.now()) {
  const hasSession = Boolean(user.activeSessionId);
  const isActive = current(user, user.activeSessionId, now, timeoutMs(settings));
  return {
    status: isActive ? 'Active' : hasSession ? 'Expired' : 'Offline',
    lastActivityAt: user.activeSessionLastActivityAt || null,
    deviceId: clean(user.activeSessionDeviceId),
    deviceType: clean(user.activeSessionDeviceType),
    startedAt: user.activeSessionStartedAt || null
  };
}

function canForceLogoutRole(actorRole, targetRole) {
  const actor = String(actorRole || '').trim().toLowerCase();
  const target = String(targetRole || '').trim().toLowerCase();
  return actor === 'super_admin' || (actor === 'admin' && target !== 'super_admin');
}

async function audit(eventType, user, req, extras = {}) {
  const forcedByAdmin = eventType === 'auth.force_logout' && req?.user;
  let dealerCode = clean(extras.dealerCode || req?.body?.dealerCode || user?.activeSessionDealerCode).toUpperCase();
  if (dealerCode) {
    const retiredDealer = await prismaService.getPrismaClient().deletedDealer.findUnique({
      where: { targetDealerCode: dealerCode },
      select: { id: true }
    });
    if (retiredDealer) dealerCode = '';
  }
  return AuditLog.create({
    eventType,
    module: 'authentication',
    severity: eventType.includes('failed') || eventType.includes('rejected') ? 'warning' : 'info',
    actorId: clean(forcedByAdmin ? req.user.id : user?._id || user?.id),
    actorName: clean(forcedByAdmin ? req.user.username : user?.username || req?.body?.username || req?.body?.login),
    actorRole: clean(forcedByAdmin ? req.user.role : user?.role),
    sessionId: clean(extras.sessionId),
    deviceId: clean(extras.deviceId || req?.body?.deviceId || user?.activeSessionDeviceId),
    dealerCode,
    ipAddress: clean(req?.ip || req?.socket?.remoteAddress),
    userAgent: clean(req?.headers?.['user-agent']),
    message: clean(extras.message),
    metadata: {
      deviceType: clean(extras.deviceType || user?.activeSessionDeviceType || deviceType(req)),
      reason: clean(extras.reason),
      performedByUserId: clean(req?.user?.id),
      performedByUsername: clean(req?.user?.username),
      affectedUserId: clean(user?._id || user?.id),
      affectedUsername: clean(user?.username),
      affectedUserRole: clean(user?.role)
    }
  });
}

async function start(user, req, dealerCode = '') {
  const id = clean(user?._id || user?.id);
  if (!id) throw new Error('User identity missing.');
  const settings = await getSettings();
  return withDatabaseTransaction(async db => {
    await db.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `auth-session:${id}`);
    const fresh = await User.findOne({ _id: id }).lean();
    if (!fresh) throw new Error('User no longer exists.');
    const incomingDeviceId = clean(req.body?.deviceId);
    const existingDeviceId = clean(fresh.activeSessionDeviceId);
    const sameBrowser = incomingDeviceId.startsWith('WEB-') && existingDeviceId === incomingDeviceId
      && deviceType(req) !== 'Android APK' && fresh.activeSessionDeviceType !== 'Android APK';
    const hasExpiredSession = Boolean(fresh.activeSessionId)
      && !current(fresh, fresh.activeSessionId, Date.now(), timeoutMs(settings));
    const recentlyExpired = !fresh.activeSessionId && fresh.lastSessionExpiredAt
      && Date.now() - new Date(fresh.lastSessionExpiredAt).getTime() < 10 * 60 * 1000;
    const expiredSessionId = hasExpiredSession ? fresh.activeSessionId : fresh.lastSessionExpiredId;
    if (current(fresh, fresh.activeSessionId, Date.now(), timeoutMs(settings)) && !sameBrowser) {
      const error = new Error('This user is already logged in on another device. Please log out from the existing device or contact your administrator.');
      error.status = 409;
      error.code = 'ACTIVE_SESSION_EXISTS';
      error.deviceType = fresh.activeSessionDeviceType || 'Another device';
      error.sessionStatus = 'Active';
      await audit('auth.login.rejected_active_session', fresh, req, {
        sessionId: fresh.activeSessionId,
        dealerCode,
        message: 'Second login blocked; existing session retained.'
      });
      return { blocked: true, error };
    }
    if (hasExpiredSession) {
      await audit('auth.session.timeout', fresh, req, {
        sessionId: fresh.activeSessionId,
        deviceId: fresh.activeSessionDeviceId,
        deviceType: fresh.activeSessionDeviceType,
        dealerCode: fresh.activeSessionDealerCode,
        message: 'Abandoned session expired during login recovery.'
      });
    }
    const sessionId = crypto.randomUUID();
    const now = new Date();
    const kind = deviceType(req);
    await User.findOneAndUpdate({ _id: id }, { $set: {
      activeSessionId: sessionId,
      activeSessionStartedAt: now,
      activeSessionLastActivityAt: now,
      activeSessionDeviceType: kind,
      activeSessionDeviceId: incomingDeviceId,
      activeSessionDealerCode: clean(dealerCode).toUpperCase(),
      lastSessionExpiredAt: null,
      lastSessionExpiredId: ''
    } }, { new: true });
    if (hasExpiredSession || recentlyExpired) {
      await audit('auth.session.relogin', fresh, req, {
        sessionId: expiredSessionId,
        dealerCode,
        deviceType: kind,
        message: 'Login recovered after session expiry.'
      });
    }
    await audit('auth.login', fresh, req, {
      sessionId,
      dealerCode,
      deviceType: kind,
      message: sameBrowser
        ? 'Login successful; previous session from this browser was replaced.'
        : 'Login successful.'
    });
    return { sessionId, deviceType: kind, heartbeatIntervalSeconds: settings.heartbeatIntervalSeconds };
  }).then(result => { if (result.blocked) throw result.error; return result; });
}

async function expire(userId, sessionId, req, settings) {
  const id = clean(userId);
  return withDatabaseTransaction(async db => {
    await db.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `auth-session:${id}`);
    const user = await User.findOne({ _id: id }).lean();
    if (!user || user.activeSessionId !== sessionId) return false;
    if (current(user, sessionId, Date.now(), timeoutMs(settings))) return true;
    const expiredAt = new Date();
    await User.findOneAndUpdate({ _id: id, activeSessionId: sessionId }, { $set: {
      activeSessionId: '',
      activeSessionStartedAt: null,
      activeSessionLastActivityAt: null,
      activeSessionDeviceId: '',
      activeSessionDeviceType: '',
      activeSessionDealerCode: '',
      lastSessionExpiredAt: expiredAt,
      lastSessionExpiredId: sessionId
    } }, { new: true });
    await audit('auth.session.timeout', user, req, {
      sessionId,
      deviceId: user.activeSessionDeviceId,
      deviceType: user.activeSessionDeviceType,
      dealerCode: user.activeSessionDealerCode,
      message: 'Session expired after inactivity.'
    });
    return false;
  });
}

async function validate(user, sessionId, req) {
  const settings = await getSettings();
  if (!sessionId || user?.activeSessionId !== sessionId) return false;
  const last = new Date(user.activeSessionLastActivityAt || 0).getTime();
  if (!Number.isFinite(last) || Date.now() - last >= timeoutMs(settings)) {
    return expire(user._id || user.id, sessionId, req, settings);
  }
  const shouldTouch = Date.now() - last >= settings.heartbeatIntervalSeconds * 1000;
  if (shouldTouch) {
    await User.findOneAndUpdate(
      { _id: user._id || user.id, activeSessionId: sessionId },
      { $set: { activeSessionLastActivityAt: new Date() } },
      { new: true }
    );
  }
  return true;
}

async function end(userId, sessionId, req, eventType = 'auth.logout', reason = '') {
  const id = clean(userId), sid = clean(sessionId);
  if (!id || !sid) return false;
  return withDatabaseTransaction(async db => {
    await db.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `auth-session:${id}`);
    const user = await User.findOne({ _id: id }).lean();
    if (!user || user.activeSessionId !== sid) return false;
    await User.findOneAndUpdate({ _id: id, activeSessionId: sid }, { $set: {
      activeSessionId: '',
      activeSessionStartedAt: null,
      activeSessionLastActivityAt: null,
      activeSessionDeviceId: '',
      activeSessionDeviceType: '',
      activeSessionDealerCode: ''
    } }, { new: true });
    await audit(eventType, user, req, {
      sessionId: sid,
      dealerCode: user.activeSessionDealerCode,
      reason,
      message: eventType === 'auth.force_logout' ? 'Administrator force logout.' : 'Logout.'
    });
    return true;
  });
}

async function browserCloseNotice(userId, sessionId, req) {
  const user = await User.findOne({ _id: clean(userId) }).lean();
  if (!user || user.activeSessionId !== clean(sessionId)) return false;
  await audit('auth.browser_close_notice', user, req, {
    sessionId,
    message: 'Browser page hidden; the authenticated session remains active.'
  });
  return true;
}

module.exports = {
  start,
  validate,
  end,
  audit,
  current,
  deviceType,
  sessionInfo,
  canForceLogoutRole,
  getSettings,
  saveSettings,
  normalizeSessionSettings,
  browserCloseNotice,
  DEFAULT_SESSION_SETTINGS,
  SESSION_SETTINGS_KEY
};
