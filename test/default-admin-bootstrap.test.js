const assert = require('node:assert/strict');
const test = require('node:test');
const { missingDefaultCredentials } = require('../services/DefaultAdminBootstrapService');

test('default admin bootstrap preserves an existing recovered password and PIN', () => {
  const existing = {
    passwordHash: '$2a$12$user-selected-password-hash',
    password: '$2a$12$user-selected-password-hash',
    pinHash: '$2a$10$user-selected-pin-hash',
    pin: '$2a$10$user-selected-pin-hash'
  };

  assert.deepEqual(missingDefaultCredentials(existing, {
    passwordHash: '$2a$10$default-password-hash',
    pinHash: '$2a$10$default-pin-hash',
    defaultPinEnabled: true
  }), {});
});

test('default admin bootstrap fills only credentials missing from an existing account', () => {
  assert.deepEqual(missingDefaultCredentials({ passwordHash: 'existing-password' }, {
    passwordHash: 'default-password',
    pinHash: 'default-pin',
    defaultPinEnabled: true
  }), { pinHash: 'default-pin', pin: 'default-pin' });
  assert.deepEqual(missingDefaultCredentials({}, {
    passwordHash: 'default-password',
    pinHash: 'default-pin',
    defaultPinEnabled: false
  }), { passwordHash: 'default-password', password: 'default-password', forcePasswordChange: false });
});
