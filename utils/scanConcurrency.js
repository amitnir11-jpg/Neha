const configuredLimit = Number(process.env.SCAN_SERVER_CONCURRENCY || process.env.SCAN_SYNC_CONCURRENCY || 4);
const MAX_ACTIVE = Math.max(2, Math.min(8, Number.isFinite(configuredLimit) ? configuredLimit : 4));
const BATCH_LIMIT = Math.max(1, MAX_ACTIVE - 1);

let active = 0;
let activeBatch = 0;
const interactiveQueue = [];
const batchQueue = [];

function pump() {
  while (active < MAX_ACTIVE) {
    let task;
    if (interactiveQueue.length) task = interactiveQueue.shift();
    else if (batchQueue.length && activeBatch < BATCH_LIMIT) task = batchQueue.shift();
    else break;

    active += 1;
    if (task.priority === 'batch') activeBatch += 1;
    Promise.resolve().then(task.work).then(task.resolve, task.reject).finally(() => {
      active -= 1;
      if (task.priority === 'batch') activeBatch -= 1;
      pump();
    });
  }
}

function runScanTask(work, options = {}) {
  if (typeof work !== 'function') return Promise.reject(new TypeError('Scan task must be a function'));
  const priority = options.priority === 'batch' ? 'batch' : 'interactive';
  return new Promise((resolve, reject) => {
    const task = { work, priority, resolve, reject };
    (priority === 'batch' ? batchQueue : interactiveQueue).push(task);
    pump();
  });
}

function scanQueueMetrics() {
  return {
    active,
    activeBatch,
    waitingInteractive: interactiveQueue.length,
    waitingBatch: batchQueue.length,
    maxActive: MAX_ACTIVE,
    maxBatch: BATCH_LIMIT
  };
}

module.exports = { runScanTask, scanQueueMetrics };
