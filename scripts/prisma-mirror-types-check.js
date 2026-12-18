const assert = require('assert');
const { Prisma } = require('../services/prisma');
const { booleanMirrorValue, modelMirrorFields, valueForMirror } = require('../models/prismaModel');
const { activeInventoryValue } = require('../utils/inventoryMovementState');

const inventory = Prisma.dmmf.datamodel.models.find((model) => model.name === 'Inventory');
const recoverySettings = Prisma.dmmf.datamodel.models.find((model) => model.name === 'RecoverySettings');
const field = (name) => inventory.fields.find((item) => item.name === name);

assert.strictEqual(booleanMirrorValue('true'), true);
assert.strictEqual(booleanMirrorValue('false'), false);
assert.strictEqual(activeInventoryValue({ activeInventory: 'true', scanType: 'OUTWARD', qty: 0 }), true);
assert.strictEqual(activeInventoryValue({ activeInventory: 'false', scanType: 'INWARD', qty: 1 }), false);
assert.strictEqual(valueForMirror({ activeInventory: 'true' }, 'activeInventory', field('activeInventory')), true);
assert.strictEqual(valueForMirror({ activeInventory: 'false' }, 'activeInventory', field('activeInventory')), false);
assert.strictEqual(valueForMirror({ remainingQty: '1.25' }, 'remainingQty', field('remainingQty')), 1.25);
assert.strictEqual(valueForMirror({ isDeleted: 'true' }, 'isDeleted', field('isDeleted')), true);
assert.strictEqual(valueForMirror({ isDeleted: 'false' }, 'isDeleted', field('isDeleted')), false);
assert.ok(valueForMirror({ deletedAt: '2026-06-22T04:39:46.184Z' }, 'deletedAt', field('deletedAt')) instanceof Date);
assert.ok(modelMirrorFields('Inventory').includes('isDeleted'), 'Inventory.isDeleted must be mirrored into its indexed PostgreSQL column');
assert.ok(modelMirrorFields('Inventory').includes('deletedAt'), 'Inventory.deletedAt must be mirrored into its indexed PostgreSQL column');
assert.ok(valueForMirror({ timestamp: '2026-06-22T04:39:46.184Z' }, 'timestamp', field('timestamp')) instanceof Date);
assert.strictEqual(valueForMirror({ dealerCode: 24780 }, 'dealerCode', field('dealerCode')), '24780');
assert.ok(modelMirrorFields('ScanAuditLog').includes('action'), 'ScanAuditLog.action must be mirrored as a required Prisma column');
assert.ok(modelMirrorFields('ScanAuditLog').includes('reason'), 'ScanAuditLog.reason must be mirrored as a required Prisma column');
assert.ok(modelMirrorFields('RecoverySettings').includes('settingKey'), 'RecoverySettings.settingKey must be mirrored so the shared question can be found');
assert.ok(modelMirrorFields('RecoverySettings').includes('answerHash'), 'RecoverySettings.answerHash must be mirrored so the shared answer can be saved and verified');
assert.ok(valueForMirror({ answerHash: 'argon2id-hash' }, 'answerHash', recoverySettings.fields.find((item) => item.name === 'answerHash')));

console.log('Prisma mirror type checks passed.');
