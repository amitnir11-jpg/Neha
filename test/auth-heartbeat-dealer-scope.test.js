const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../public/ui.js'), 'utf8');

function functionsBetween(start, end) {
  const begin = source.indexOf(start), finish = source.indexOf(end, begin);
  assert.ok(begin >= 0 && finish > begin);
  return source.slice(begin, finish);
}

test('heartbeat does not inherit a stale dealer; scoped writes still do', () => {
  const code = functionsBetween('  function shouldAttachDealerScope(', '  let dealerContextVersion');
  const context = vm.createContext({ URL, FormData, window: { location: { origin: 'https://testing.invalid' } },
    state: { token: 'test' }, activeDealerId: () => 'OLD-DEALER', cleanDealerCode: x => String(x || '').toUpperCase() });
  vm.runInContext(code, context);
  const heartbeat = context.withActiveDealerBody({}, '/api/auth/heartbeat');
  assert.equal(Object.keys(heartbeat).length, 0);
  const explicit = context.withActiveDealerBody({ dealerCode: 'CHOSEN' }, '/api/auth/select-dealer');
  assert.equal(explicit.dealerCode, 'CHOSEN');
  const scoped = context.withActiveDealerBody({}, '/api/scans/process');
  assert.equal(scoped.dealerCode, 'OLD-DEALER');
});

test('heartbeat only ends the session for authentication failure', async () => {
  const code = functionsBetween('  async function sendAuthSessionHeartbeat()', '  function clearSession()');
  for (const status of [401, 403, 503]) {
    let cleared = false, redirected = false;
    const context = vm.createContext({ state: { token: 'valid' }, authSessionHeartbeatInFlight: false,
      api: async () => { throw Object.assign(new Error('failed'), { status }); },
      stopAuthSessionHeartbeat() {}, clearSession() { cleared = true; },
      navigateTo() { redirected = true; }, console: { warn() {} } });
    vm.runInContext(code, context);
    await context.sendAuthSessionHeartbeat();
    assert.equal(cleared, status === 401);
    assert.equal(redirected, status === 401);
  }
});
