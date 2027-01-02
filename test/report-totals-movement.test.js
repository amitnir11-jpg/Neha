const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyMovement } = require('../utils/reportTotals');

test('classifyMovement returns report fields used by central valuation', () => {
  const result = classifyMovement({
    dmsStock: 20,
    averageDemand: 10,
    forecast: 3,
    safetyStock: 1,
    rop: 5,
    movementCodeA: 'A'
  }, 2);

  assert.deepEqual(result, {
    movementType: 'Critical Shortage',
    movementStatus: 'Fast Moving',
    priorityMovementStatus: 'Critical Shortage',
    fastMoving: true,
    slowMoving: false,
    deadStock: false,
    criticalShortage: true,
    excessStock: true,
    movementLabels: ['Fast Moving', 'Critical Shortage', 'Excess Stock']
  });
});
