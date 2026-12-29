const test = require('node:test');
const assert = require('node:assert/strict');
const {
  current,
  deviceType,
  start,
  validate,
  end,
  browserCloseNotice,
  sessionInfo,
  canForceLogoutRole,
  normalizeSessionSettings,
  DEFAULT_SESSION_SETTINGS
} = require('../services/AuthSessionService');
const User = require('../models/User');
const Setting = require('../models/Setting');
const AuditLog = require('../models/AuditLog');
const prismaService = require('../services/prisma');
const { prisma } = prismaService;

Setting.findOne = () => ({ async lean() { return { ...DEFAULT_SESSION_SETTINGS }; } });

function windowsRequest(deviceId, remoteAddress = '') {
  return {
    headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0' },
    body: { deviceId },
    socket: { remoteAddress }
  };
}

test('browser login identifies a WEB device as Windows, not Android', () => {
  assert.equal(deviceType(windowsRequest('WEB-PC-123')), 'Windows PC');
});

test('login auditing omits dealer scope for a permanently retired dealer', async () => {
  const original = {
    findOne: User.findOne,
    findOneAndUpdate: User.findOneAndUpdate,
    auditCreate: AuditLog.create,
    transaction: prisma.$transaction,
    getPrismaClient: prismaService.getPrismaClient
  };
  const user = { _id: 'user-retired-dealer', username: 'operator', activeSessionId: '' };
  let auditEntry;
  try {
    prisma.$transaction = async work => work({ $executeRawUnsafe: async () => 1 });
    prismaService.getPrismaClient = () => ({
      deletedDealer: { findUnique: async ({ where }) => where.targetDealerCode === '10720' ? { id: 'retired-1' } : null }
    });
    User.findOne = () => ({ async lean() { return { ...user }; } });
    User.findOneAndUpdate = async (_filter, update) => ({ ...user, ...update.$set });
    AuditLog.create = async entry => { auditEntry = entry; return {}; };
    await start(user, { ...windowsRequest('APK-RET-1'), body: { deviceId: 'APK-RET-1', dealerCode: '10720' } }, '10720');
    assert.equal(auditEntry.eventType, 'auth.login');
    assert.equal(auditEntry.dealerCode, '');
  } finally {
    User.findOne = original.findOne;
    User.findOneAndUpdate = original.findOneAndUpdate;
    AuditLog.create = original.auditCreate;
    prisma.$transaction = original.transaction;
    prismaService.getPrismaClient = original.getPrismaClient;
  }
});

test('an active session remains current regardless of device ID', () => {
  const now = Date.now();
  const user = { activeSessionId: 'session-1', activeSessionLastActivityAt: new Date(now) };
  assert.equal(current(user, 'session-1', now), true);
  assert.equal(current(user, 'session-2', now), false);
});

test('a fresh password login from the same browser replaces its stale session', async () => {
  const original = { findOne: User.findOne, findOneAndUpdate: User.findOneAndUpdate,
    auditCreate: AuditLog.create, transaction: prisma.$transaction };
  const user = { _id: 'user-1', username: 'operator', activeSessionId: 'session-1',
    activeSessionLastActivityAt: new Date(), activeSessionDeviceId: 'WEB-PC-123',
    activeSessionDeviceType: 'Windows PC' };
  try {
    prisma.$transaction = async work => work({ $executeRawUnsafe: async () => 1 });
    User.findOne = () => ({ async lean() { return { ...user }; } });
    let saved;
    User.findOneAndUpdate = async (_filter, update) => { saved = update.$set; return { ...user, ...saved }; };
    AuditLog.create = async () => ({});
    const result = await start(user, windowsRequest('WEB-PC-123'));
    assert.notEqual(result.sessionId, 'session-1');
    assert.equal(saved.activeSessionId, result.sessionId);
    assert.equal(saved.activeSessionDeviceId, 'WEB-PC-123');
  } finally {
    User.findOne = original.findOne;
    User.findOneAndUpdate = original.findOneAndUpdate;
    AuditLog.create = original.auditCreate;
    prisma.$transaction = original.transaction;
  }
});

test('a different browser on loopback cannot replace an active Windows session', async () => {
  const original = { findOne: User.findOne, findOneAndUpdate: User.findOneAndUpdate,
    auditCreate: AuditLog.create, transaction: prisma.$transaction };
  const user = { _id: 'user-1', username: 'operator', activeSessionId: 'session-1',
    activeSessionLastActivityAt: new Date(), activeSessionDeviceId: 'WEB-OLD-PROFILE',
    activeSessionDeviceType: 'Windows PC' };
  try {
    prisma.$transaction = async work => work({ $executeRawUnsafe: async () => 1 });
    User.findOne = () => ({ async lean() { return { ...user }; } });
    User.findOneAndUpdate = () => { throw new Error('Existing session must remain unchanged'); };
    AuditLog.create = async () => ({});
    await assert.rejects(start(user, windowsRequest('WEB-NEW-PROFILE', '::ffff:127.0.0.1')), error =>
      error.code === 'ACTIVE_SESSION_EXISTS' && error.status === 409);
    assert.equal(user.activeSessionId, 'session-1');
  } finally {
    User.findOne = original.findOne;
    User.findOneAndUpdate = original.findOneAndUpdate;
    AuditLog.create = original.auditCreate;
    prisma.$transaction = original.transaction;
  }
});

test('a login from a different browser is still blocked while the first session is active', async () => {
  const original = { findOne: User.findOne, findOneAndUpdate: User.findOneAndUpdate,
    auditCreate: AuditLog.create, transaction: prisma.$transaction };
  const user = { _id: 'user-1', username: 'operator', activeSessionId: 'session-1',
    activeSessionLastActivityAt: new Date(), activeSessionDeviceId: 'WEB-PC-123',
    activeSessionDeviceType: 'Windows PC' };
  try {
    prisma.$transaction = async work => work({ $executeRawUnsafe: async () => 1 });
    User.findOne = () => ({ async lean() { return { ...user }; } });
    User.findOneAndUpdate = () => { throw new Error('Existing session must remain unchanged'); };
    AuditLog.create = async () => ({});
    await assert.rejects(start(user, windowsRequest('WEB-PC-456')), error =>
      error.code === 'ACTIVE_SESSION_EXISTS' && error.status === 409);
  } finally {
    User.findOne = original.findOne;
    User.findOneAndUpdate = original.findOneAndUpdate;
    AuditLog.create = original.auditCreate;
    prisma.$transaction = original.transaction;
  }
});

test('simultaneous logins serialize so only one device acquires the session', async () => {
  const original = {
    findOne: User.findOne,
    findOneAndUpdate: User.findOneAndUpdate,
    auditCreate: AuditLog.create,
    transaction: prisma.$transaction
  };
  const user = { _id: 'user-race', username: 'operator', activeSessionId: '' };
  const events = [];
  let transactionTail = Promise.resolve();
  try {
    prisma.$transaction = async work => {
      let release;
      const previous = transactionTail;
      transactionTail = new Promise(resolve => { release = resolve; });
      await previous;
      try {
        return await work({ $executeRawUnsafe: async () => 1 });
      } finally {
        release();
      }
    };
    User.findOne = () => ({ async lean() { return { ...user }; } });
    User.findOneAndUpdate = async (_filter, update) => {
      Object.assign(user, update.$set);
      return { ...user };
    };
    AuditLog.create = async entry => { events.push(entry); return {}; };
    const results = await Promise.allSettled([
      start(user, windowsRequest('WEB-PC-100')),
      start(user, windowsRequest('WEB-PC-200'))
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const rejected = results.find(result => result.status === 'rejected');
    assert.equal(rejected.reason.code, 'ACTIVE_SESSION_EXISTS');
    assert.ok(user.activeSessionId);
    assert.ok(events.some(entry => entry.eventType === 'auth.login.rejected_active_session'));
  } finally {
    User.findOne = original.findOne;
    User.findOneAndUpdate = original.findOneAndUpdate;
    AuditLog.create = original.auditCreate;
    prisma.$transaction = original.transaction;
  }
});

test('abandoned sessions expire after the configured inactivity timeout', () => {
  const now = Date.now();
  const user = { activeSessionId: 'stale-session', activeSessionLastActivityAt: new Date(now - 61000) };
  const settings = { ...DEFAULT_SESSION_SETTINGS, sessionExpiryTimeoutSeconds: 60 };
  assert.equal(current(user, 'stale-session', now, 60000), false);
  assert.equal(sessionInfo(user, settings, now).status, 'Expired');
  assert.deepEqual(sessionInfo({ activeSessionId: '' }, DEFAULT_SESSION_SETTINGS, now).status, 'Offline');
});

test('a later login recovers an abandoned session after timeout', async () => {
  const original = {
    findOne: User.findOne,
    findOneAndUpdate: User.findOneAndUpdate,
    auditCreate: AuditLog.create,
    transaction: prisma.$transaction
  };
  const user = {
    _id: 'user-expired',
    username: 'operator',
    activeSessionId: 'old-session',
    activeSessionStartedAt: new Date(Date.now() - 7200000),
    activeSessionLastActivityAt: new Date(Date.now() - 7200000),
    activeSessionDeviceId: 'APK-OLD',
    activeSessionDeviceType: 'Android APK'
  };
  const events = [];
  try {
    prisma.$transaction = async work => work({ $executeRawUnsafe: async () => 1 });
    User.findOne = () => ({ async lean() { return { ...user }; } });
    User.findOneAndUpdate = async (_filter, update) => {
      Object.assign(user, update.$set);
      return { ...user };
    };
    AuditLog.create = async entry => { events.push(entry); return {}; };
    const result = await start(user, windowsRequest('WEB-PC-999'));
    assert.notEqual(result.sessionId, 'old-session');
    assert.equal(user.activeSessionId, result.sessionId);
    assert.equal(events.some(entry => entry.eventType === 'auth.session.timeout'), true);
  } finally {
    User.findOne = original.findOne;
    User.findOneAndUpdate = original.findOneAndUpdate;
    AuditLog.create = original.auditCreate;
    prisma.$transaction = original.transaction;
  }
});

test('heartbeat expires an abandoned session after the configured timeout', async () => {
  const original = {
    findOne: User.findOne,
    findOneAndUpdate: User.findOneAndUpdate,
    auditCreate: AuditLog.create,
    transaction: prisma.$transaction
  };
  const user = {
    _id: 'user-timeout',
    username: 'operator',
    activeSessionId: 'expired-session',
    activeSessionLastActivityAt: new Date(Date.now() - 7200000),
    activeSessionStartedAt: new Date(Date.now() - 7200000),
    activeSessionDeviceId: 'APK-OLD',
    activeSessionDeviceType: 'Android APK'
  };
  const events = [];
  try {
    prisma.$transaction = async work => work({ $executeRawUnsafe: async () => 1 });
    User.findOne = () => ({ async lean() { return { ...user }; } });
    User.findOneAndUpdate = async (_filter, update) => {
      Object.assign(user, update.$set);
      return { ...user };
    };
    AuditLog.create = async entry => { events.push(entry); return {}; };
    assert.equal(await validate(user, 'expired-session', windowsRequest('WEB-PC-999')), false);
    assert.equal(user.activeSessionId, '');
    assert.equal(events.filter(entry => entry.eventType === 'auth.session.timeout').length, 1);
  } finally {
    User.findOne = original.findOne;
    User.findOneAndUpdate = original.findOneAndUpdate;
    AuditLog.create = original.auditCreate;
    prisma.$transaction = original.transaction;
  }
});

test('force logout revokes the active session and records the administrator action', async () => {
  const original = {
    findOne: User.findOne,
    findOneAndUpdate: User.findOneAndUpdate,
    auditCreate: AuditLog.create,
    transaction: prisma.$transaction
  };
  const user = {
    _id: 'user-force',
    username: 'operator',
    activeSessionId: 'session-to-revoke',
    activeSessionLastActivityAt: new Date(),
    activeSessionDeviceId: 'APK-1',
    activeSessionDeviceType: 'Android APK'
  };
  const events = [];
  try {
    prisma.$transaction = async work => work({ $executeRawUnsafe: async () => 1 });
    User.findOne = () => ({ async lean() { return { ...user }; } });
    User.findOneAndUpdate = async (_filter, update) => {
      Object.assign(user, update.$set);
      return { ...user };
    };
    AuditLog.create = async entry => { events.push(entry); return {}; };
    assert.equal(await end('user-force', 'session-to-revoke', {
      user: { id: 'admin-1', username: 'root' },
      body: {},
      headers: {},
      socket: {}
    }, 'auth.force_logout', 'Confirmed by admin'), true);
    assert.equal(user.activeSessionId, '');
    assert.equal(await validate(user, 'session-to-revoke', windowsRequest('APK-OLD')), false);
    assert.equal(events[0].eventType, 'auth.force_logout');
    assert.equal(events[0].metadata.performedByUserId, 'admin-1');
    assert.equal(events[0].actorId, 'admin-1');
    assert.equal(events[0].metadata.affectedUserId, 'user-force');
  } finally {
    User.findOne = original.findOne;
    User.findOneAndUpdate = original.findOneAndUpdate;
    AuditLog.create = original.auditCreate;
    prisma.$transaction = original.transaction;
  }
});

test('admin session management can end non-super-admin sessions only', () => {
  assert.equal(canForceLogoutRole('admin', 'admin'), true);
  assert.equal(canForceLogoutRole('admin', 'audit_user'), true);
  assert.equal(canForceLogoutRole('admin', 'super_admin'), false);
  assert.equal(canForceLogoutRole('super_admin', 'super_admin'), true);
  assert.equal(canForceLogoutRole('audit_user', 'audit_user'), false);
});

test('a pagehide notice never logs out an active browser session', async () => {
  const original = { findOne: User.findOne, findOneAndUpdate: User.findOneAndUpdate, auditCreate: AuditLog.create };
  const user = { _id: 'user-pagehide', username: 'operator', activeSessionId: 'live-session', activeSessionLastActivityAt: new Date() };
  const events = [];
  try {
    User.findOne = () => ({ async lean() { return { ...user }; } });
    User.findOneAndUpdate = async () => ({ ...user });
    AuditLog.create = async entry => { events.push(entry); return {}; };
    assert.equal(await browserCloseNotice('user-pagehide', 'live-session', windowsRequest('WEB-PC-100')), true);
    assert.equal(user.activeSessionId, 'live-session');
    assert.equal(events[0].eventType, 'auth.browser_close_notice');
    assert.equal(events[0].message, 'Browser page hidden; the authenticated session remains active.');
  } finally {
    User.findOne = original.findOne;
    User.findOneAndUpdate = original.findOneAndUpdate;
    AuditLog.create = original.auditCreate;
  }
});

test('session settings enforce a heartbeat shorter than the expiry timeout', () => {
  assert.deepEqual(normalizeSessionSettings({
    heartbeatIntervalSeconds: 30,
    sessionExpiryTimeoutSeconds: 20
  }), {
    automaticRecoveryEnabled: true,
    heartbeatIntervalSeconds: 30,
    sessionExpiryTimeoutSeconds: 60,
    activityMonitoringEnabled: true
  });
});

