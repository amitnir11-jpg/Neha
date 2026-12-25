const assert = require('node:assert/strict');
const test = require('node:test');
const { runScanTask, scanQueueMetrics } = require('../utils/scanConcurrency');

test('offline batches leave a slot for interactive scans and interactive work runs first', async () => {
  const started = [];
  const releases = [];
  const work = (name, priority) => runScanTask(() => {
    started.push(name);
    return new Promise(resolve => releases.push(() => resolve(name)));
  }, { priority });

  const initial = Array.from({ length: 4 }, (_, index) => work(`batch-${index}`, 'batch'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scanQueueMetrics().activeBatch, scanQueueMetrics().maxBatch);
  assert.equal(started.length, scanQueueMetrics().maxBatch);

  const waitingBatch = work('batch-waiting', 'batch');
  const interactive = work('interactive', 'interactive');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(started.includes('interactive'));
  assert.ok(!started.includes('batch-waiting'), 'queued batch cannot take the reserved slot');

  let complete = false;
  const finished = Promise.all([...initial, waitingBatch, interactive]).finally(() => { complete = true; });
  while (!complete) {
    await new Promise(resolve => setImmediate(resolve));
    while (releases.length) releases.shift()();
  }
  await finished;
  assert.equal(scanQueueMetrics().active, 0);
});
