const test = require('node:test');
const assert = require('node:assert/strict');
const { scanSourceStamp, transactionTracking, transactionTrail } = require('../utils/transactionTracking');

test('classifies web/mobile/manual and formats server timestamps in IST', () => {
  assert.equal(scanSourceStamp({ deviceId: 'MOB-1', source: 'barcode' }), 'Mobile Scan');
  assert.equal(scanSourceStamp({ deviceId: 'WEB-1', source: 'barcode' }), 'Web Scan');
  assert.equal(scanSourceStamp({ deviceId: 'MOB-1', source: { source: 'manual' } }), 'Manual Entry');
  const tracked = transactionTracking({ userId: 'U1', userName: 'Alice', serverReceivedAt: '2026-11-04T10:00:00Z', timestamp: '2000-01-01' });
  assert.equal(tracked.transactionDate, '04/11/2026');
  assert.equal(tracked.transactionTime, '15:30:00');
});

test('preserves original user and quantity and separately traces subsequent manual additions', () => {
  const original = { uniqueScanId: 'S1', scanType: 'INWARD', qty: 5, binLocation: 'A1', userId: 'U1', userName: 'Alice', source: 'manual', timestamp: '2026-11-04T10:00:00Z' };
  const current = { ...original, qty: 8 };
  const trail = transactionTrail([current], [{ id: 'L1', scanId: 'S1', action: 'UPDATE', oldData: original, newData: current, performedByUserId: 'U2', performedByName: 'Bob', timestamp: '2026-11-04T11:00:00Z' }]);
  assert.equal(trail.length, 2);
  assert.equal(trail[0].quantity, 5);
  assert.equal(trail[0].transactionUserId, 'U1');
  assert.equal(trail[1].quantity, 3);
  assert.equal(trail[1].transactionUserId, 'U2');
  assert.equal(trail.reduce((sum, row) => sum + row.quantity, 0), 8);
});
