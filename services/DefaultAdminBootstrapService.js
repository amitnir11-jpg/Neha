'use strict';

function missingDefaultCredentials(existingAdmin, { passwordHash, pinHash, defaultPinEnabled }) {
  const update = {};
  if (!existingAdmin?.passwordHash && !existingAdmin?.password) {
    update.passwordHash = passwordHash;
    update.password = passwordHash;
    update.forcePasswordChange = false;
  }
  if (defaultPinEnabled && !existingAdmin?.pinHash && !existingAdmin?.pin) {
    update.pinHash = pinHash;
    update.pin = pinHash;
  }
  return update;
}

module.exports = { missingDefaultCredentials };
