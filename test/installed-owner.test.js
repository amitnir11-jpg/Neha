const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const control = require('../services/AccessControlService');
const { missingDefaultCredentials } = require('../services/DefaultAdminBootstrapService');

async function bootstrap(existing, env = {}) {
  const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
  const start = source.indexOf('async function createDefaultAdmin() {');
  const end = source.indexOf('\nasync function runPostgresStartupTasks()', start);
  let saved;
  const context = {
    process: { env }, DEFAULT_ADMIN_USERNAME: 'admin', DEFAULT_ADMIN_PASSWORD: 'secret',
    DEFAULT_ADMIN_PIN: '', ENSURE_DEFAULT_ADMIN_LOGIN: false, ADMIN_PERMISSIONS: {},
    missingDefaultCredentials,
    bcrypt: { hash: async () => 'hash' },
    authRoutes: { normalizeRole: value => String(value).toLowerCase() },
    User: {
      findOne: async () => existing,
      create: async value => { saved = value; },
      updateOne: async (_, value) => { saved = { ...existing, ...value }; }
    }
  };
  vm.createContext(context);
  await vm.runInContext(source.slice(start, end) + '\ncreateDefaultAdmin()', context);
  return saved;
}

const localOwner = { DAKSH_INSTALLED_OWNER: 'true', DAKSH_DEPLOY_TARGET: 'local' };
const existing = { _id: 'owner', role: 'admin', email: 'owner@example.test', passwordHash: 'existing-password', dealerAccess: ['ALL'] };

test('fresh installation owner can open every navigation tab and its data functions', async () => {
  const owner = await bootstrap(null, localOwner);
  assert.equal(owner.role, 'super_admin');
  for (const resource of control.RESOURCES) {
    const access = control.effectivePermissions({}, owner, resource.id);
    for (const action of resource.actions) assert.equal(access[action], true, resource.id + ':' + action);
  }
});

test('installer update repairs existing owner without changing their password', async () => {
  const owner = await bootstrap(existing, localOwner);
  assert.equal(owner.role, 'super_admin');
  assert.equal(owner.passwordHash, existing.passwordHash);
});

test('startup preserves existing Super Admin and does not promote ordinary hosted admins', async () => {
  assert.equal((await bootstrap({ ...existing, role: 'super_admin' })).role, 'super_admin');
  assert.equal((await bootstrap(existing)).role, 'admin');
  assert.equal((await bootstrap(existing, { ...localOwner, DAKSH_DEPLOY_TARGET: 'railway' })).role, 'admin');
});
