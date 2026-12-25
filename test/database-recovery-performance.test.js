const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');

test('Railway starts HTTP before database migrations so startup retries can handle sleeping Postgres', () => {
  const packageJson = JSON.parse(fs.readFileSync(require.resolve('../package.json'), 'utf8'));
  assert.equal(packageJson.scripts.start, 'node scripts/railway-start.js');
});

test('Prisma pool settings are bounded and preserve existing URL options', () => {
  const { configurePrismaPool } = require('../utils/postgresEnv');
  const configured = new URL(configurePrismaPool('postgresql://user:pass@db.example/railway?sslmode=require'));
  assert.equal(configured.searchParams.get('connection_limit'), '5');
  assert.equal(configured.searchParams.get('connect_timeout'), '5');
  assert.equal(configured.searchParams.get('sslmode'), 'require');
  const preserved = new URL(configurePrismaPool('postgresql://user:pass@db.example/railway?connection_limit=2&connect_timeout=3'));
  assert.equal(preserved.searchParams.get('connection_limit'), '2');
  assert.equal(preserved.searchParams.get('connect_timeout'), '3');
});

test('Prisma reconnects with bounded backoff after a sleeping PostgreSQL endpoint wakes', async () => {
  const previousUrl = process.env.DATABASE_URL;
  const { prisma, connectDatabase, isDatabaseReady, markDatabaseUnavailable } = require('../services/prisma');
  const originalConnect = prisma.$connect;
  const originalQueryRaw = prisma.$queryRaw;
  let attempts = 0;
  try {
    process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:5432/test?connection_limit=1';
    prisma.$connect = async () => {
      attempts += 1;
      if (attempts < 3) throw Object.assign(new Error('test database is waking'), { code: 'P1001' });
    };
    prisma.$queryRaw = async () => [{ connected: 1 }];
    markDatabaseUnavailable(new Error('test reset'), { reconnect: false });
    assert.equal(await connectDatabase(), true);
    assert.equal(isDatabaseReady(), true);
    assert.equal(attempts, 3);
    markDatabaseUnavailable(new Error('test cleanup'), { reconnect: false });
  } finally {
    prisma.$connect = originalConnect;
    prisma.$queryRaw = originalQueryRaw;
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  }
});

test('user dealer access reads do not write legacy mappings during login or list requests', async () => {
  const auth = require('../routes/auth');
  const UserDealerMapping = require('../models/UserDealerMapping');
  const originalFind = UserDealerMapping.find;
  const originalUpdateMany = UserDealerMapping.updateMany;
  const originalFindOneAndUpdate = UserDealerMapping.findOneAndUpdate;
  let writes = 0;
  try {
    UserDealerMapping.find = () => ({ select: () => ({ lean: async () => [] }) });
    UserDealerMapping.updateMany = async () => { writes += 1; };
    UserDealerMapping.findOneAndUpdate = async () => { writes += 1; };
    const access = await auth.userDealerAccessCodes({ _id: 'legacy-user', dealerAccess: ['D01', 'D02'] });
    assert.deepEqual(access, ['D01', 'D02']);
    assert.equal(writes, 0);
  } finally {
    UserDealerMapping.find = originalFind;
    UserDealerMapping.updateMany = originalUpdateMany;
    UserDealerMapping.findOneAndUpdate = originalFindOneAndUpdate;
  }
});

test('admin user-list dealer access batching preserves mapped and legacy access with one mapping query', async () => {
  const auth = require('../routes/auth');
  const UserDealerMapping = require('../models/UserDealerMapping');
  const originalFind = UserDealerMapping.find;
  let calls = 0;
  let query;
  try {
    UserDealerMapping.find = (filter) => {
      calls += 1;
      query = filter;
      return {
        select: (projection) => {
          assert.equal(projection, 'userId dealerId');
          return { lean: async () => [
            { userId: 'mapped-1', dealerId: ' d01 ' },
            { userId: 'mapped-1', dealerId: 'D02' }
          ] };
        }
      };
    };
    const result = await auth.userDealerAccessCodesByUser([
      { _id: 'mapped-1', dealerAccess: ['OLD'] },
      { _id: 'legacy-2', dealerAccess: ['D03', 'D04'] }
    ]);
    assert.deepEqual(result.get('mapped-1'), ['D01', 'D02']);
    assert.deepEqual(result.get('legacy-2'), ['D03', 'D04']);
    assert.deepEqual(query, { userId: { $in: ['mapped-1', 'legacy-2'] }, isActive: true });
    assert.equal(calls, 1);
  } finally {
    UserDealerMapping.find = originalFind;
  }
});
