const crypto = require('crypto');
const nodemailer = require('nodemailer');
const argon2 = require('argon2');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const PasswordResetToken = require('../models/PasswordResetToken');
const RecoveryChallenge = require('../models/AuthenticationRecoveryChallenge');
const AuditLog = require('../models/AuditLog');
const RecoverySettings = require('../models/RecoverySettings');
const { withDatabaseTransaction } = require('./prisma');

const CHALLENGE_TTL_MS = 30 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const GRANT_TTL_MS = 10 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_USERNAME_CHALLENGES_PER_IP = 10;
const USERNAME_RECOVERY_EMAIL_SENTINEL = 'username-recovery@invalid.local';
const GENERIC_START = 'If the account can be recovered with the details provided, a verification code has been sent to its registered email address.';
const INVALID = 'The verification could not be completed. Check the details or request a new code.';
const QUESTIONS = Object.freeze([
  { key: 'first_school', label: 'What was the name of your first school?' },
  { key: 'childhood_city', label: 'In which city did you spend most of your childhood?' },
  { key: 'first_job', label: 'What was your first job?' },
  { key: 'favorite_teacher', label: 'What was the surname of a favorite teacher?' },
  { key: 'custom_phrase', label: 'What private phrase did you choose?' }
]);
const QUESTION_BY_KEY = new Map(QUESTIONS.map(item => [item.key, item.label]));
let nextPruneAt = 0;

function clean(value, limit = 254) { return String(value || '').normalize('NFKC').trim().slice(0, limit); }
function emailOf(value) { return clean(value).toLowerCase(); }
function appEnv() { return String(process.env.APP_ENV || 'production').trim().toLowerCase(); }
function ipOf(req) { return String(req.ip || req.socket?.remoteAddress || '').replace('::ffff:', '').slice(0, 128); }
function digest(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function codeDigest(challenge, code) {
  return crypto.createHmac('sha256', String(process.env.JWT_SECRET || 'daksh_inventory_secret'))
    .update(`${challenge}:${code}`).digest('hex');
}
function fixedEquals(left, right) {
  const a = Buffer.from(String(left || ''), 'hex');
  const b = Buffer.from(String(right || ''), 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}
function answerValue(value) { return clean(value, 200).toLocaleLowerCase('en-US').replace(/\s+/g, ' '); }
function active(user) { return Boolean(user && user.approved !== false && user.active !== false && user.isActive !== false); }
function findQuestion(key) { return QUESTION_BY_KEY.get(String(key || '')) || ''; }
async function recoveryQuestionChoices() {
  const settings = await RecoverySettings.findOne({ settingKey: 'shared' }).lean().catch(() => null);
  const sharedQuestion = findQuestion(settings?.questionKey);
  return {
    sharedQuestion: Boolean(sharedQuestion && settings?.answerHash),
    questions: sharedQuestion && settings?.answerHash
      ? [{ key: settings.questionKey, question: sharedQuestion }]
      : QUESTIONS.map(({ key, label }) => ({ key, question: label }))
  };
}
function publicAccount(user) {
  const roles = { super_admin: 'Super Admin', admin: 'Admin', audit_user: 'Audit User', mobile_user: 'Mobile User' };
  const role = String(user.role || 'audit_user').toLowerCase();
  return { userId: user._id || user.id, username: String(user.username || ''), name: String(user.name || ''), role: roles[role] || 'Audit User' };
}
function passwordProblem(value) {
  const password = String(value || '');
  if (password.length < 8 || !/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
    return 'Use at least 8 characters with an uppercase letter, lowercase letter, number, and special character.';
  }
  return '';
}
async function audit(eventType, req, result, user = null, metadata = {}) {
  try {
    await AuditLog.create({
      eventType, module: 'authentication', severity: result === 'SUCCESS' ? 'info' : 'warning',
      actorId: String(user?._id || user?.id || ''), actorName: String(user?.username || ''), actorRole: String(user?.role || ''),
      ipAddress: ipOf(req), userAgent: String(req.headers?.['user-agent'] || '').slice(0, 500),
      message: `${eventType} ${result}`, metadata: { result, ...metadata }
    });
  } catch (error) {
    console.error('Authentication recovery audit write failed:', error.message);
  }
}
function mailer() {
  const user = String(process.env.EMAIL_USER || process.env.GMAIL_USER || process.env.SMTP_USER || '').trim();
  const pass = String(process.env.EMAIL_APP_PASSWORD || process.env.GMAIL_PASS || process.env.SMTP_PASS || '').replace(/\s/g, '');
  if (!user || !pass) throw new Error('Recovery email is not configured');
  if (user.toLowerCase() !== 'dakshinventory@gmail.com') throw new Error('Unexpected recovery email sender');
  return { user, transport: nodemailer.createTransport({
    host: 'smtp.gmail.com', port: 465, secure: true, connectionTimeout: 10000,
    greetingTimeout: 10000, socketTimeout: 15000, auth: { user, pass }
  }) };
}
async function sendCode(email, code) {
  const { user, transport } = mailer();
  await transport.sendMail({
    from: { name: String(process.env.EMAIL_FROM_NAME || 'Daksh Inventory Solution v2'), address: user },
    to: email, subject: 'Daksh Inventory recovery code',
    text: `Your Daksh Inventory verification code is ${code}. It expires in 10 minutes. If you did not request this, ignore this email. Do not share this code.`,
    html: `<p>Your Daksh Inventory verification code is <strong>${code}</strong>.</p><p>It expires in 10 minutes. If you did not request this, ignore this email. Do not share this code.</p>`
  });
}
async function matchingUsers(email, purpose, username) {
  const rows = await User.find({ email }).lean();
  return rows.filter(user => active(user)
    && user.securityQuestionKey && user.securityAnswerHash
    && (purpose !== 'password' || !username || String(user.username || '').toLowerCase() === username));
}
async function start(body, req) {
  const email = emailOf(body.email);
  const purpose = String(body.purpose || '');
  const username = clean(body.username, 80).toLowerCase();
  if (purpose !== 'password') {
    return { status: 400, success: false, message: 'Use security question verification to recover your username.' };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { status: 400, success: false, message: 'Enter a valid registered email address.' };
  }
  const now = new Date();
  if (Date.now() >= nextPruneAt) {
    nextPruneAt = Date.now() + 60 * 60 * 1000;
    await RecoveryChallenge.deleteMany({ expiresAt: { $lt: now } });
  }
  const since = new Date(now.getTime() - 15 * 60 * 1000);
  const ip = ipOf(req);
  const ipCount = ip ? await RecoveryChallenge.countDocuments({ requestIp: ip, purpose, createdAt: { $gt: since } }) : 0;
  const emailCount = await RecoveryChallenge.countDocuments({ email, createdAt: { $gt: since } });
  if (ipCount >= 10 || emailCount >= 5) {
    await audit('auth.recovery.start', req, 'RATE_LIMITED', null, { purpose });
    return { status: 429, success: false, message: 'Too many recovery attempts. Please wait 15 minutes before trying again.' };
  }
  const users = await matchingUsers(email, purpose, username);
  const rawChallenge = crypto.randomBytes(32).toString('base64url');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await RecoveryChallenge.create({
    challengeHash: digest(rawChallenge), email, purpose, username: purpose === 'password' ? username : null,
    codeHash: codeDigest(rawChallenge, code), attemptCount: 0,
    codeExpiresAt: new Date(now.getTime() + CODE_TTL_MS),
    expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS), requestIp: ip, createdAt: now
  });
  if (users.length) {
    try {
      await sendCode(email, code);
      await audit('auth.recovery.code_sent', req, 'SUCCESS', null, { purpose });
    } catch (error) {
      console.error('Recovery verification email could not be sent:', error.message);
      await audit('auth.recovery.code_sent', req, 'EMAIL_UNAVAILABLE', null, { purpose });
    }
  } else {
    await audit('auth.recovery.start', req, 'NO_MATCH', null, { purpose });
  }
  return { status: 200, success: true, challengeId: rawChallenge, message: GENERIC_START };
}
async function startUsername(req) {
  const now = new Date();
  if (Date.now() >= nextPruneAt) {
    nextPruneAt = Date.now() + 60 * 60 * 1000;
    await RecoveryChallenge.deleteMany({ expiresAt: { $lt: now } });
  }
  const since = new Date(now.getTime() - 15 * 60 * 1000);
  const ip = ipOf(req);
  const ipCount = ip ? await RecoveryChallenge.countDocuments({ requestIp: ip, purpose: 'username', createdAt: { $gt: since } }) : 0;
  if (ipCount >= MAX_USERNAME_CHALLENGES_PER_IP) {
    await audit('auth.recovery.username_start', req, 'RATE_LIMITED');
    return { status: 429, success: false, message: 'Too many recovery attempts. Please wait 15 minutes before trying again.' };
  }
  const rawChallenge = crypto.randomBytes(32).toString('base64url');
  await RecoveryChallenge.create({
    challengeHash: digest(rawChallenge), email: USERNAME_RECOVERY_EMAIL_SENTINEL, purpose: 'username', username: null,
    codeHash: digest(crypto.randomBytes(32)), codeExpiresAt: new Date(now.getTime() + CODE_TTL_MS),
    attemptCount: 0, expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS), requestIp: ip, createdAt: now
  });
  await audit('auth.recovery.username_start', req, 'STARTED');
  const recoveryQuestions = await recoveryQuestionChoices();
  return { status: 200, success: true, challengeId: rawChallenge,
    ...recoveryQuestions };
}
async function startPassword(req) {
  const now = new Date();
  if (Date.now() >= nextPruneAt) {
    nextPruneAt = Date.now() + 60 * 60 * 1000;
    await RecoveryChallenge.deleteMany({ expiresAt: { $lt: now } });
  }
  const since = new Date(now.getTime() - 15 * 60 * 1000);
  const ip = ipOf(req);
  const ipCount = ip ? await RecoveryChallenge.countDocuments({ requestIp: ip, purpose: 'password', createdAt: { $gt: since } }) : 0;
  if (ipCount >= MAX_USERNAME_CHALLENGES_PER_IP) {
    await audit('auth.recovery.password_start', req, 'RATE_LIMITED');
    return { status: 429, success: false, message: 'Too many recovery attempts. Please wait 15 minutes before trying again.' };
  }
  const rawChallenge = crypto.randomBytes(32).toString('base64url');
  await RecoveryChallenge.create({
    challengeHash: digest(rawChallenge), email: USERNAME_RECOVERY_EMAIL_SENTINEL, purpose: 'password', username: null,
    codeHash: digest(crypto.randomBytes(32)), codeExpiresAt: new Date(now.getTime() + CODE_TTL_MS),
    attemptCount: 0, expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS), requestIp: ip, createdAt: now
  });
  await audit('auth.recovery.password_start', req, 'STARTED');
  const recoveryQuestions = await recoveryQuestionChoices();
  return { status: 200, success: true, challengeId: rawChallenge,
    ...recoveryQuestions };
}
async function loadChallenge(raw, purpose = '', allowLocked = false) {
  const challenge = await RecoveryChallenge.findOne({ challengeHash: digest(raw || '') });
  if (!challenge || challenge.usedAt || new Date(challenge.expiresAt).getTime() <= Date.now()
    || (purpose && challenge.purpose !== purpose)
    || (!allowLocked && challenge.lockedUntil && new Date(challenge.lockedUntil).getTime() > Date.now())) return null;
  return challenge;
}
async function failAttempt(challenge, req, eventType) {
  const count = Number(challenge.attemptCount || 0) + 1;
  const update = { attemptCount: count };
  if (count >= MAX_ATTEMPTS) update.lockedUntil = new Date(Date.now() + LOCK_MS);
  await RecoveryChallenge.updateOne({ _id: challenge._id }, { $set: update });
  await audit(eventType, req, 'REJECTED');
}
async function verifyEmail(body, req) {
  const raw = clean(body.challengeId, 100);
  const challenge = await loadChallenge(raw);
  const supplied = String(body.code || '').replace(/\s/g, '');
  if (!challenge || challenge.emailVerifiedAt || new Date(challenge.codeExpiresAt || 0).getTime() <= Date.now() || !/^\d{6}$/.test(supplied)) return { status: 400, success: false, message: INVALID };
  if (!fixedEquals(codeDigest(raw, supplied), challenge.codeHash)) {
    await failAttempt(challenge, req, 'auth.recovery.code_rejected');
    return { status: 400, success: false, message: INVALID };
  }
  const now = new Date();
  await RecoveryChallenge.updateOne({ _id: challenge._id }, { $set: { emailVerifiedAt: now } });
  const users = await matchingUsers(challenge.email, challenge.purpose, challenge.username);
  const keys = [...new Set(users.map(user => user.securityQuestionKey).filter(findQuestion))];
  if (!users.length || !keys.length) {
    await audit('auth.recovery.email_verified', req, 'NO_ELIGIBLE_ACCOUNT');
    return { status: 400, success: false, message: INVALID };
  }
  return { status: 200, success: true, questions: keys.map(key => ({ key, question: findQuestion(key) })) };
}
async function verifyAnswer(body, req) {
  const raw = clean(body.challengeId, 100);
  const challenge = await loadChallenge(raw, '', true);
  const questionOnly = ['username', 'password'].includes(challenge?.purpose) && challenge.email === USERNAME_RECOVERY_EMAIL_SENTINEL;
  if (!challenge || (!questionOnly && !challenge.emailVerifiedAt) || challenge.grantHash || !findQuestion(body.questionKey)) return { status: 400, success: false, message: INVALID };
  if (challenge.lockedUntil && new Date(challenge.lockedUntil).getTime() > Date.now()) {
    return { status: 429, success: false, message: 'Too many incorrect security answers. Please wait 15 minutes before trying again.' };
  }
  const settings = questionOnly ? await RecoverySettings.findOne({ settingKey: 'shared' }).lean().catch(() => null) : null;
  const users = questionOnly
    ? await User.find(settings?.questionKey ? {} : { securityQuestionKey: body.questionKey }).lean()
    : await matchingUsers(challenge.email, challenge.purpose, challenge.username);
  const sharedAnswerConfigured = Boolean(questionOnly && settings?.answerHash);
  const sharedAnswerMatchesQuestion = Boolean(sharedAnswerConfigured && settings.questionKey === String(body.questionKey));
  const eligible = users.filter(user => active(user)
    && (!questionOnly || (sharedAnswerConfigured
      ? sharedAnswerMatchesQuestion
      : user.securityQuestionKey === String(body.questionKey) && Boolean(user.securityAnswerHash)))
    && (questionOnly && sharedAnswerMatchesQuestion ? true : Boolean(user.securityAnswerHash)));
  const normalized = answerValue(body.answer);
  let matched = [];
  if (normalized) {
    for (const user of eligible) {
      const answerHash = sharedAnswerMatchesQuestion ? settings.answerHash : user.securityAnswerHash;
      try { if (await argon2.verify(answerHash, normalized)) matched.push(user); } catch (_) {}
    }
  }
  if (!matched.length) {
    await failAttempt(challenge, req, 'auth.recovery.answer_rejected');
    return { status: 400, success: false, message: questionOnly
      ? 'Incorrect security answer. Please try again.' : INVALID };
  }
  const grant = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + GRANT_TTL_MS);
  await RecoveryChallenge.updateOne({ _id: challenge._id }, { $set: {
    questionKey: String(body.questionKey), grantHash: digest(grant), grantExpiresAt: expiresAt,
    verifiedUserIds: matched.map(user => String(user._id || user.id))
  } });
  await audit('auth.recovery.identity_verified', req, 'SUCCESS', matched[0], { purpose: challenge.purpose, matchedAccounts: matched.length });
  return { status: 200, success: true, grant, accounts: matched.map(publicAccount) };
}
async function complete(body, req) {
  const perfStartedAt = Date.now();
  const grant = clean(body.grant, 100);
  const password = String(body.newPassword || '');
  const confirm = String(body.confirmPassword || '');
  if (!grant) return { status: 400, success: false, message: INVALID };
  const challenge = await RecoveryChallenge.findOne({ grantHash: digest(grant) });
  const questionOnly = challenge?.email === USERNAME_RECOVERY_EMAIL_SENTINEL;
  if (!challenge || challenge.purpose !== 'password' || (!questionOnly && !challenge.emailVerifiedAt) || challenge.usedAt
    || new Date(challenge.grantExpiresAt || 0).getTime() <= Date.now()) return { status: 400, success: false, message: INVALID };
  if (password !== confirm) return { status: 400, success: false, message: 'New password and confirmation must match.' };
  const problem = passwordProblem(password);
  if (problem) return { status: 400, success: false, message: problem };
  const userId = clean(body.userId, 100);
  const verifiedIds = Array.isArray(challenge.verifiedUserIds) ? challenge.verifiedUserIds.map(String) : [];
  if (!verifiedIds.includes(userId)) return { status: 403, success: false, message: 'Select an account that passed identity verification.' };
  const changedAt = new Date();
  // Password hashing is CPU work and does not need to hold the database
  // transaction open, especially while the recovery challenge row is locked.
  const passwordHash = await bcrypt.hash(password, 12);
  let user;
  try {
    user = await withDatabaseTransaction(async () => {
      const freshChallenge = await RecoveryChallenge.findOne({ _id: challenge._id });
      if (!freshChallenge || freshChallenge.usedAt || new Date(freshChallenge.grantExpiresAt || 0).getTime() <= Date.now()) return null;
      const target = await User.findById(userId);
      if (!target || !active(target) || !verifiedIds.includes(String(target._id || target.id))
        || (!questionOnly && String(target.email || '').toLowerCase() !== challenge.email)) return null;
      const result = await RecoveryChallenge.updateOne({ _id: challenge._id, usedAt: null }, { $set: { usedAt: changedAt } });
      if (result.matchedCount !== 1) return null;
      target.passwordHash = passwordHash;
      target.password = passwordHash;
      target.forcePasswordChange = false;
      target.passwordChangedAt = changedAt;
      target.activeSessionId = '';
      target.activeSessionStartedAt = null;
      target.activeSessionLastActivityAt = null;
      target.activeSessionDeviceId = '';
      target.activeSessionDeviceType = '';
      target.activeSessionDealerCode = '';
      await target.save();
      await PasswordResetToken.updateMany({ userId, appEnv: appEnv(), usedAt: null }, { $set: { usedAt: changedAt } });
      await RecoveryChallenge.updateMany({ email: challenge.email, usedAt: null }, { $set: { usedAt: changedAt } });
      return target;
    });
  } catch (error) {
    console.error('Recovery password update failed:', error.message);
    return { status: 503, success: false, message: 'Unable to reset the password right now. Please try again.' };
  }
  if (!user) return { status: 400, success: false, message: INVALID };
  await audit('auth.recovery.password_changed', req, 'SUCCESS', user);
  if (process.env.AUTH_PERF_LOGS === 'true') console.info('[PASSWORD_UPDATE_PERF]', JSON.stringify({
    durationMs: Date.now() - perfStartedAt, status: 'committed', method: 'security-recovery'
  }));
  return { status: 200, success: true, message: 'Password reset successfully. Please log in again with your new password.' };
}
async function setSecurityQuestion(user, questionKey, answer, req) {
  const label = findQuestion(questionKey);
  const normalized = answerValue(answer);
  if (!label) return { status: 400, success: false, message: 'Choose a security question from the list.' };
  const isSuperAdmin = String(user?.role || '').toLowerCase() === 'super_admin';
  // The shared recovery question is configured once by Super Admin and does
  // not depend on the administrator having a personal email address.
  if (!isSuperAdmin && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailOf(user?.email))) {
    return { status: 400, success: false, message: 'Ask an Admin to add a valid registered email address before setting up your personal recovery question.' };
  }
  if (normalized.length < 3 || normalized.length > 200) return { status: 400, success: false, message: 'Enter an answer between 3 and 200 characters.' };
  const answerHash = await argon2.hash(normalized, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
  if (isSuperAdmin) {
    // The shared setting is the source of truth for Super Admin recovery.
    // Do not perform a second, unrelated User update after the shared setting
    // commits: a failure there must not turn a successful save into a 503.
    await RecoverySettings.findOneAndUpdate(
      { settingKey: 'shared' },
      { $set: { questionKey: String(questionKey), answerHash, updatedAt: new Date() } },
      { upsert: true, new: true }
    );
    try { await audit('auth.recovery.security_question_updated', req, 'SUCCESS', user); } catch (auditError) {
      console.error('Recovery question audit logging failed:', auditError.message);
    }
    return { status: 200, success: true, message: 'Shared recovery security question saved successfully.' };
  }

  await User.findByIdAndUpdate(user.id || user._id, { $set: {
    securityQuestionKey: String(questionKey), securityAnswerHash: answerHash,
    securityQuestionUpdatedAt: new Date()
  } }, { new: true });
  await audit('auth.recovery.security_question_updated', req, 'SUCCESS', user);
  return { status: 200, success: true, message: 'Your recovery security question has been saved.' };
}

module.exports = { GENERIC_START, INVALID, QUESTIONS, USERNAME_RECOVERY_EMAIL_SENTINEL, complete, findQuestion, passwordProblem, setSecurityQuestion, start, startPassword, startUsername, verifyAnswer, verifyEmail };
