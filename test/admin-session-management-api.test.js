const assert = require('node:assert/strict');
const { test } = require('node:test');
const authRouter = require('../routes/auth');
const User = require('../models/User');
const authSessions = require('../services/AuthSessionService');

test('Admin session list hides Super Admin sessions and returns safe session details', async () => {
  const route = authRouter.stack.find((layer) => layer.route?.path === '/sessions')?.route;
  assert.ok(route, 'session management endpoint is registered');
  const handler = route.stack.at(-1).handle;
  const previousFind = User.find;
  const previousSettings = authSessions.getSettings;
  let response;
  let statusCode = 200;
  User.find = () => ({
    select() { return this; },
    lean: async () => [
      { _id: 'admin-1', username: 'admin', name: 'Admin', role: 'admin', activeSessionId: 'session-a', activeSessionLastActivityAt: new Date(), activeSessionDeviceType: 'Windows PC' },
      { _id: 'super-1', username: 'root', name: 'Root', role: 'super_admin', activeSessionId: 'session-b', activeSessionLastActivityAt: new Date() }
    ]
  });
  authSessions.getSettings = async () => authSessions.DEFAULT_SESSION_SETTINGS;
  try {
    await handler({ user: { id: 'admin-1', role: 'admin' } }, {
      json(value) { response = value; return this; },
      status(code) { statusCode = code; return this; }
    });
    assert.equal(statusCode, 200);
    assert.equal(response.success, true);
    assert.deepEqual(response.sessions.map((session) => session.username), ['admin']);
    assert.equal(response.sessions[0].status, 'Active');
    assert.equal(response.sessions[0].deviceType, 'Windows PC');
    assert.equal(Object.hasOwn(response.sessions[0], 'activeSessionId'), false);
  } finally {
    User.find = previousFind;
    authSessions.getSettings = previousSettings;
  }
});
