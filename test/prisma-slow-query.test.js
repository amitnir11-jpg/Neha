const assert = require('node:assert/strict');
const test = require('node:test');

test('slow-query logging records duration without exposing query values', async () => {
  const prismaPath = require.resolve('../services/prisma');
  const clientPath = require.resolve('@prisma/client');
  const previousPrisma = require.cache[prismaPath];
  const previousClient = require.cache[clientPath];
  const previousThreshold = process.env.PRISMA_SLOW_QUERY_MS;
  const originalWarn = console.warn;
  let testClient;
  class TestPrismaClient {
    constructor(options) { this.options = options; testClient = this; }
    $on(event, listener) { if (event === 'query') this.queryListener = listener; }
    $extends(extension) { this.extension = extension; return this; }
  }

  process.env.PRISMA_SLOW_QUERY_MS = '10';
  require.cache[clientPath] = {
    id: clientPath, filename: clientPath, loaded: true,
    exports: { PrismaClient: TestPrismaClient, Prisma: { TransactionIsolationLevel: { Serializable: 'Serializable' } } }
  };
  delete require.cache[prismaPath];
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try {
    const { prisma } = require('../services/prisma');
    const operation = prisma.extension.query.$allOperations;
    assert.equal(typeof operation, 'function');
    await operation({ model: 'User', operation: 'findMany', args: {}, query: async () => [] });
    await operation({ model: 'User', operation: 'findMany', args: {}, query: async () => {
      await new Promise(resolve => setTimeout(resolve, 12));
      return [];
    } });
    testClient.queryListener({ duration: 15, query: "SELECT * FROM users WHERE email = 'private@example.test' AND id = 123" });
    assert.equal(warnings.length, 2);
    assert.match(warnings[0][0], /\[SLOW QUERY\]/);
    assert.ok(JSON.parse(warnings[0][1]).durationMs >= 10);
    assert.match(warnings[1][0], /\[SLOW SQL SHAPE\]/);
    assert.doesNotMatch(warnings[1][1], /private@example\.test|123/);
  } finally {
    console.warn = originalWarn;
    if (previousThreshold === undefined) delete process.env.PRISMA_SLOW_QUERY_MS;
    else process.env.PRISMA_SLOW_QUERY_MS = previousThreshold;
    if (previousPrisma) require.cache[prismaPath] = previousPrisma;
    else delete require.cache[prismaPath];
    if (previousClient) require.cache[clientPath] = previousClient;
    else delete require.cache[clientPath];
  }
});
