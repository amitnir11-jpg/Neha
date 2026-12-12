const test = require('node:test');
const assert = require('node:assert/strict');
const sync = require('../routes/sync');

test('mobile UPI sync batches process scans concurrently within the configured bound', async () => {
  let active = 0;
  let maxActive = 0;
  const values = await sync.mapWithConcurrency([0, 1, 2, 3, 4, 5], 3, async (value) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 8));
    active -= 1;
    return value * 2;
  });

  assert.equal(maxActive, 3);
  assert.deepEqual(values, [0, 2, 4, 6, 8, 10]);
});

test('a saved scan emits row updates without recalculating global dashboard aggregates', () => {
  const events = [];
  sync.emitEnterpriseRealtime({ emit: (event, payload) => events.push({ event, payload }) }, [{
    dealerCode: '1234', auditId: 'AUD-1', partNumber: 'PART-1', uniqueScanId: 'scan-1'
  }]);

  assert.deepEqual(events.map((event) => event.event), ['scan:saved', 'scan:new']);
});
