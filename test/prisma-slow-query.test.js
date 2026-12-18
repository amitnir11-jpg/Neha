const assert = require('node:assert/strict');
const test = require('node:test');

test('slow-query logging records duration without exposing query values', async () => {
  const prismaPath = require.resolve('../services/prisma');
  const clientPath = require.resolve('@prisma/client');
  const previousPrisma = require.cache[prismaPath];
  const previousClient = require.cache[clientPath];
  const previousThreshold = process.env.PRISMA_SLOW_QUERY_MS;
  const originalWarn = console.warn;
  class TestPrismaClient {
    constructor(options) { this.options = options; }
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
    assert.equal(warnings.length, 1);
    assert.match(warnings[0][0], /\[SLOW QUERY\]/);
    assert.ok(JSON.parse(warnings[0][1]).durationMs >= 10);
    assert.doesNotMatch(warnings[0][1], /private@example\.test/);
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
