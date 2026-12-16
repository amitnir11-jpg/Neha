const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const argon2 = require('argon2');
const bcrypt = require('bcryptjs');
const express = require('express');

process.env.JWT_SECRET = 'test-recovery-secret';
const User = require('../models/User');
const RecoveryChallenge = require('../models/AuthenticationRecoveryChallenge');
const PasswordResetToken = require('../models/PasswordResetToken');
const AuditLog = require('../models/AuditLog');
const RecoverySettings = require('../models/RecoverySettings');
const { prisma } = require('../services/prisma');
const authRoutes = require('../routes/auth');
const recovery = require('../services/AuthenticationRecoveryService');

function req() { return { ip: '127.0.0.1', headers: { 'user-agent': 'recovery-test' }, socket: {} }; }

test('email verification plus Argon2id answer is required before account details are returned', async () => {
  const originals = {
    find: User.find, findOne: RecoveryChallenge.findOne, updateOne: RecoveryChallenge.updateOne,
    auditCreate: AuditLog.create
  };
  const candidate = {
    _id: 'user-a', username: 'operator-a', role: 'audit_user', email: 'operator@example.com',
    approved: true, active: true, isActive: true, securityQuestionKey: 'first_school',
    securityAnswerHash: await argon2.hash('northview', { type: argon2.argon2id })
  };
  const rawChallenge = 'known-test-challenge';
  const code = '123456';
  const codeHash = crypto.createHmac('sha256', process.env.JWT_SECRET)
    .update(`${rawChallenge}:${code}`).digest('hex');
  const challenge = {
    _id: 'challenge-a', email: candidate.email, purpose: 'username', username: null,
    challengeHash: crypto.createHash('sha256').update(rawChallenge).digest('hex'),
    codeHash, codeExpiresAt: new Date(Date.now() + 60_000), expiresAt: new Date(Date.now() + 60_000), attemptCount: 0, emailVerifiedAt: null,
    usedAt: null, verifiedUserIds: []
  };
  try {
    User.find = () => ({ lean: async () => [candidate] });
    RecoveryChallenge.findOne = async filter => filter.challengeHash === challenge.challengeHash || filter._id === challenge._id ? challenge : null;
    RecoveryChallenge.updateOne = async (_filter, update) => { Object.assign(challenge, update.$set || {}); return { matchedCount: 1 }; };
    AuditLog.create = async () => ({});

    const emailResult = await recovery.verifyEmail({ challengeId: rawChallenge, code }, req());
    assert.equal(emailResult.success, true);
    assert.deepEqual(emailResult.questions, [{ key: 'first_school', question: 'What was the name of your first school?' }]);
    assert.equal(Object.hasOwn(emailResult, 'accounts'), false);

    const wrongAnswer = await recovery.verifyAnswer({ challengeId: rawChallenge, questionKey: 'first_school', answer: 'wrong' }, req());
    assert.equal(wrongAnswer.status, 400);
    assert.equal(Object.hasOwn(wrongAnswer, 'accounts'), false);

    const verified = await recovery.verifyAnswer({ challengeId: rawChallenge, questionKey: 'first_school', answer: '  NorthView ' }, req());
    assert.equal(verified.success, true);
    assert.equal(verified.accounts.length, 1);
    assert.deepEqual(verified.accounts[0], { userId: 'user-a', username: 'operator-a', name: '', role: 'Audit User' });
    assert.ok(verified.grant);
  } finally {
    User.find = originals.find;
    RecoveryChallenge.findOne = originals.findOne;
    RecoveryChallenge.updateOne = originals.updateOne;
    AuditLog.create = originals.auditCreate;
  }
});

test('username recovery starts without email and returns only the supported question choices', async () => {
  const originals = {
    countDocuments: RecoveryChallenge.countDocuments, deleteMany: RecoveryChallenge.deleteMany,
    create: RecoveryChallenge.create, auditCreate: AuditLog.create, userFind: User.find
  };
  let saved;
  try {
    RecoveryChallenge.countDocuments = async () => 0;
    RecoveryChallenge.deleteMany = async () => ({ deletedCount: 0 });
    RecoveryChallenge.create = async row => { saved = row; return row; };
    AuditLog.create = async () => ({});
    User.find = () => { throw new Error('Username recovery must not query account names before verification.'); };

    const result = await recovery.startUsername(req());
    assert.equal(result.status, 200);
    assert.ok(result.challengeId);
    assert.ok(result.questions.some(item => item.key === 'first_school'));
    assert.equal(Object.hasOwn(result, 'accounts'), false);
    assert.equal(saved.email, recovery.USERNAME_RECOVERY_EMAIL_SENTINEL);
    assert.equal(saved.purpose, 'username');
    assert.equal(Object.hasOwn(saved, 'username'), true);
    assert.equal(saved.username, null);
    assert.equal(Object.hasOwn(saved, 'code'), false);
  } finally {
    RecoveryChallenge.countDocuments = originals.countDocuments;
    RecoveryChallenge.deleteMany = originals.deleteMany;
    RecoveryChallenge.create = originals.create;
    AuditLog.create = originals.auditCreate;
    User.find = originals.userFind;
  }
});

test('email-free username recovery verifies Argon2id answers before revealing matching usernames', async () => {
  const originals = {
    userFind: User.find, challengeFindOne: RecoveryChallenge.findOne,
    challengeUpdateOne: RecoveryChallenge.updateOne, auditCreate: AuditLog.create
  };
  const candidate = {
    _id: 'user-no-email', username: 'operator-no-email', role: 'audit_user', email: 'private@example.com',
    approved: true, active: true, isActive: true, securityQuestionKey: 'first_school',
    securityAnswerHash: await argon2.hash('northview', { type: argon2.argon2id })
  };
  const rawChallenge = 'email-free-username-challenge';
  const challenge = {
    _id: 'challenge-no-email', email: recovery.USERNAME_RECOVERY_EMAIL_SENTINEL, purpose: 'username', username: null,
    challengeHash: crypto.createHash('sha256').update(rawChallenge).digest('hex'),
    expiresAt: new Date(Date.now() + 60_000), attemptCount: 0, emailVerifiedAt: null,
    usedAt: null, grantHash: null, verifiedUserIds: []
  };
  let query;
  try {
    User.find = filter => { query = filter; return { lean: async () => [candidate] }; };
    RecoveryChallenge.findOne = async filter => filter.challengeHash === challenge.challengeHash ? challenge : null;
    RecoveryChallenge.updateOne = async (_filter, update) => { Object.assign(challenge, update.$set || {}); return { matchedCount: 1 }; };
    AuditLog.create = async () => ({});

    const wrong = await recovery.verifyAnswer({ challengeId: rawChallenge, questionKey: 'first_school', answer: 'wrong answer' }, req());
    assert.equal(wrong.status, 400);
    assert.equal(wrong.message, 'Incorrect security answer. Please try again.');
    assert.equal(Object.hasOwn(wrong, 'accounts'), false);
    assert.deepEqual(query, { securityQuestionKey: 'first_school' });

    const verified = await recovery.verifyAnswer({ challengeId: rawChallenge, questionKey: 'first_school', answer: '  NorthView ' }, req());
    assert.equal(verified.success, true);
    assert.deepEqual(verified.accounts, [{ userId: 'user-no-email', username: 'operator-no-email', name: '', role: 'Audit User' }]);
    assert.equal(verified.accounts[0].email, undefined);
    assert.ok(verified.grant);
  } finally {
    User.find = originals.userFind;
    RecoveryChallenge.findOne = originals.challengeFindOne;
    RecoveryChallenge.updateOne = originals.challengeUpdateOne;
    AuditLog.create = originals.auditCreate;
  }
});

test('Super Admin shared answer reveals every active password-reset account, including accounts without personal answers', async () => {
  const originals = {
    userFind: User.find, settingsFindOne: RecoverySettings.findOne,
    challengeFindOne: RecoveryChallenge.findOne, challengeUpdateOne: RecoveryChallenge.updateOne,
    auditCreate: AuditLog.create
  };
  const users = [
    { _id: 'admin-1', username: 'root-admin', role: 'super_admin', name: 'Root', active: true, approved: true },
    { _id: 'audit-1', username: 'auditor-1', role: 'audit_user', name: 'Auditor One', active: true, approved: true },
    { _id: 'mobile-1', username: 'mobile-1', role: 'mobile_user', name: 'Mobile One', active: true, approved: true },
    { _id: 'audit-2', username: 'auditor-2', role: 'audit_user', name: 'Auditor Two', active: true, approved: true },
    { _id: 'inactive-1', username: 'inactive-user', role: 'audit_user', name: 'Inactive', active: false, approved: true }
  ];
  const rawChallenge = 'shared-password-reset-challenge';
  const challenge = {
    _id: 'challenge-shared', email: recovery.USERNAME_RECOVERY_EMAIL_SENTINEL, purpose: 'password', username: null,
    challengeHash: crypto.createHash('sha256').update(rawChallenge).digest('hex'),
    expiresAt: new Date(Date.now() + 60_000), attemptCount: 0, usedAt: null, grantHash: null,
    verifiedUserIds: []
  };
  const settings = { settingKey: 'shared', questionKey: 'first_school', answerHash: await argon2.hash('northview', { type: argon2.argon2id }) };
  let query;
  try {
    User.find = filter => { query = filter; return { lean: async () => users }; };
    RecoverySettings.findOne = () => ({ lean: async () => settings });
    RecoveryChallenge.findOne = async filter => filter.challengeHash === challenge.challengeHash ? challenge : null;
    RecoveryChallenge.updateOne = async (_filter, update) => { Object.assign(challenge, update.$set || {}); return { matchedCount: 1 }; };
    AuditLog.create = async () => ({});

    const verified = await recovery.verifyAnswer({ challengeId: rawChallenge, questionKey: 'first_school', answer: 'NorthView' }, req());

    assert.equal(verified.success, true);
    assert.deepEqual(query, {});
    assert.deepEqual(verified.accounts.map(account => account.userId), ['admin-1', 'audit-1', 'mobile-1', 'audit-2']);
    assert.deepEqual(challenge.verifiedUserIds, ['admin-1', 'audit-1', 'mobile-1', 'audit-2']);
  } finally {
    User.find = originals.userFind;
    RecoverySettings.findOne = originals.settingsFindOne;
    RecoveryChallenge.findOne = originals.challengeFindOne;
    RecoveryChallenge.updateOne = originals.challengeUpdateOne;
    AuditLog.create = originals.auditCreate;
  }
});

test('email-free username recovery locks after five incorrect answers', async () => {
  const originals = {
    userFind: User.find, challengeFindOne: RecoveryChallenge.findOne,
    challengeUpdateOne: RecoveryChallenge.updateOne, auditCreate: AuditLog.create
  };
  const rawChallenge = 'username-lockout-challenge';
  const challenge = {
    _id: 'challenge-lockout', email: recovery.USERNAME_RECOVERY_EMAIL_SENTINEL, purpose: 'username',
    challengeHash: crypto.createHash('sha256').update(rawChallenge).digest('hex'),
    expiresAt: new Date(Date.now() + 60_000), attemptCount: 0, emailVerifiedAt: null,
    usedAt: null, grantHash: null
  };
  try {
    User.find = () => ({ lean: async () => [] });
    RecoveryChallenge.findOne = async filter => filter.challengeHash === challenge.challengeHash ? challenge : null;
    RecoveryChallenge.updateOne = async (_filter, update) => { Object.assign(challenge, update.$set || {}); return { matchedCount: 1 }; };
    AuditLog.create = async () => ({});

    for (let index = 0; index < 5; index++) {
      const result = await recovery.verifyAnswer({ challengeId: rawChallenge, questionKey: 'first_school', answer: 'wrong' }, req());
      assert.equal(result.message, 'Incorrect security answer. Please try again.');
    }
    const locked = await recovery.verifyAnswer({ challengeId: rawChallenge, questionKey: 'first_school', answer: 'wrong' }, req());
    assert.equal(locked.status, 429);
    assert.match(locked.message, /15 minutes/);
  } finally {
    User.find = originals.userFind;
    RecoveryChallenge.findOne = originals.challengeFindOne;
    RecoveryChallenge.updateOne = originals.challengeUpdateOne;
    AuditLog.create = originals.auditCreate;
  }
});

test('security answer setup stores an Argon2id hash rather than the answer', async () => {
  const original = User.findByIdAndUpdate;
  const originalAudit = AuditLog.create;
  let saved;
  try {
    User.findByIdAndUpdate = async (_id, update) => { saved = update.$set; return saved; };
    AuditLog.create = async () => ({});
    const result = await recovery.setSecurityQuestion({ id: 'user-b', username: 'operator-b', role: 'audit_user', email: 'operator-b@example.com' }, 'first_job', '  First Shop  ', req());
    assert.equal(result.success, true);
    assert.match(saved.securityAnswerHash, /^\$argon2id\$/);
    assert.equal(saved.securityAnswerHash.includes('first shop'), false);
    assert.equal(saved.securityQuestionKey, 'first_job');
  } finally {
    User.findByIdAndUpdate = original;
    AuditLog.create = originalAudit;
  }
});

test('new passwords must match the existing application strength rules', () => {
  assert.match(recovery.passwordProblem('short'), /8 characters/);
  assert.equal(recovery.passwordProblem('GoodPass9!'), '');
});

test('normal users are rejected by the authenticated admin recovery gate', () => {
  let passed = false;
  let status = 0;
  authRoutes.requireAdmin({ user: { role: 'audit_user' } }, {
    status(value) { status = value; return this; },
    json() { return this; }
  }, () => { passed = true; });
  assert.equal(passed, false);
  assert.equal(status, 403);
});

test('an Admin cannot use admin recovery to reset a Super Admin account', async () => {
  const original = User.findById;
  try {
    User.findById = () => ({ lean: async () => ({ _id: 'super-user', role: 'super_admin', active: true, approved: true }) });
    await assert.rejects(
      authRoutes.protectSuperAdminMutation({ id: 'admin-user', role: 'admin' }, 'super-user', {}),
      error => error.status === 403
    );
  } finally {
    User.findById = original;
  }
});

test('successful recovery consumes its grant and clears active sessions', async () => {
  const originals = {
    findById: User.findById, findOne: RecoveryChallenge.findOne,
    updateOne: RecoveryChallenge.updateOne, updateMany: RecoveryChallenge.updateMany,
    resetUpdateMany: PasswordResetToken.updateMany,
    auditCreate: AuditLog.create, transaction: prisma.$transaction
  };
  const rawGrant = 'one-use-grant';
  const user = {
    _id: 'user-reset', username: 'operator-reset', email: 'reset@example.com', role: 'audit_user',
    active: true, approved: true, passwordHash: 'old-hash', activeSessionId: 'old-session',
    async save() { this.saved = true; }
  };
  const challenge = {
    _id: 'challenge-reset', email: user.email, purpose: 'password', username: user.username,
    grantHash: crypto.createHash('sha256').update(rawGrant).digest('hex'),
    grantExpiresAt: new Date(Date.now() + 60_000), emailVerifiedAt: new Date(), usedAt: null,
    verifiedUserIds: [user._id]
  };
  try {
    RecoveryChallenge.findOne = async filter => (filter.grantHash === challenge.grantHash || filter._id === challenge._id) ? challenge : null;
    RecoveryChallenge.updateOne = async (filter, update) => {
      if (filter.usedAt === null && challenge.usedAt) return { matchedCount: 0 };
      Object.assign(challenge, update.$set || {});
      return { matchedCount: 1 };
    };
    RecoveryChallenge.updateMany = async () => ({ matchedCount: 1 });
    PasswordResetToken.updateMany = async () => ({ matchedCount: 1 });
    User.findById = async () => user;
    AuditLog.create = async () => ({});
    prisma.$transaction = async work => work({ $executeRawUnsafe: async () => 1 });

    const targetMismatch = await recovery.complete({
      grant: rawGrant, userId: 'another-account', newPassword: 'SecurePass9!', confirmPassword: 'SecurePass9!'
    }, req());
    assert.equal(targetMismatch.status, 403);
    assert.equal(user.passwordHash, 'old-hash');

    const result = await recovery.complete({
      grant: rawGrant, userId: user._id, newPassword: 'SecurePass9!', confirmPassword: 'SecurePass9!'
    }, req());
    assert.equal(result.success, true);
    assert.equal(user.saved, true);
    assert.notEqual(user.passwordHash, 'old-hash');
    assert.equal(await bcrypt.compare('SecurePass9!', user.passwordHash), true, 'the committed password works immediately with the login verifier');
    assert.equal(user.password, user.passwordHash);
    assert.equal(user.activeSessionId, '');
    assert.ok(user.passwordChangedAt instanceof Date);
    const replay = await recovery.complete({
      grant: rawGrant, userId: user._id, newPassword: 'AnotherPass8!', confirmPassword: 'AnotherPass8!'
    }, req());
    assert.equal(replay.success, false);
  } finally {
    User.findById = originals.findById;
    RecoveryChallenge.findOne = originals.findOne;
    RecoveryChallenge.updateOne = originals.updateOne;
    RecoveryChallenge.updateMany = originals.updateMany;
    PasswordResetToken.updateMany = originals.resetUpdateMany;
    AuditLog.create = originals.auditCreate;
    prisma.$transaction = originals.transaction;
  }
});

test('public recovery start API keeps account existence private', async t => {
  const originals = {
    find: User.find,
    countDocuments: RecoveryChallenge.countDocuments,
    deleteMany: RecoveryChallenge.deleteMany,
    create: RecoveryChallenge.create,
    auditCreate: AuditLog.create
  };
  const created = [];
  try {
    User.find = () => ({ lean: async () => [] });
    RecoveryChallenge.countDocuments = async () => 0;
    RecoveryChallenge.deleteMany = async () => ({ deletedCount: 0 });
    RecoveryChallenge.create = async row => { created.push(row); return row; };
    AuditLog.create = async () => ({});
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRoutes);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const oldUsernameFlow = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/recovery/start`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'username', email: 'missing@example.com' })
    });
    assert.equal(oldUsernameFlow.status, 400);
    assert.match((await oldUsernameFlow.json()).message, /security question/);
    const usernameResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/recovery/username/start`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({})
    });
    const usernameBody = await usernameResponse.json();
    assert.equal(usernameResponse.status, 200);
    assert.ok(usernameBody.challengeId);
    assert.ok(usernameBody.questions.length > 0);
    assert.equal(Object.hasOwn(usernameBody, 'accounts'), false);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/recovery/start`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'password', email: 'missing@example.com' })
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.success, true);
    assert.match(body.message, /If the account can be recovered/);
    assert.ok(body.challengeId);
    assert.doesNotMatch(JSON.stringify(body), /missing@example\.com|username|role/i);
    assert.equal(created.length, 2);
    assert.equal(created[0].email, recovery.USERNAME_RECOVERY_EMAIL_SENTINEL);
    assert.equal(created[0].purpose, 'username');
    assert.match(created[1].codeHash, /^[a-f0-9]{64}$/);
    assert.equal(Object.hasOwn(created[1], 'code'), false);
  } finally {
    User.find = originals.find;
    RecoveryChallenge.countDocuments = originals.countDocuments;
    RecoveryChallenge.deleteMany = originals.deleteMany;
    RecoveryChallenge.create = originals.create;
    AuditLog.create = originals.auditCreate;
  }
});
