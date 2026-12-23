const { PrismaClient, Prisma } = require('@prisma/client');
const { AsyncLocalStorage } = require('async_hooks');
const { createHash } = require('crypto');
const { isDatabaseConnectionError } = require('../utils/databaseErrors');
const {
  acceptedDatabaseEnvVars,
  applyResolvedDatabaseUrl,
  configurePrismaPool = (url) => url,
  maskDatabaseUrl
} = require('../utils/postgresEnv');

let resolvedDatabaseUrl = applyResolvedDatabaseUrl();
if (resolvedDatabaseUrl.url) {
  const pooledUrl = configurePrismaPool(resolvedDatabaseUrl.url);
  process.env.DATABASE_URL = pooledUrl;
  resolvedDatabaseUrl = { ...resolvedDatabaseUrl, url: pooledUrl };
}

const configuredSlowQueryMs = Number(process.env.DATABASE_SLOW_QUERY_MS || process.env.PRISMA_SLOW_QUERY_MS || 0);
const slowQueryThresholdMs = Number.isFinite(configuredSlowQueryMs) && configuredSlowQueryMs > 0 ? configuredSlowQueryMs : 500;
const prismaLogLevels = process.env.PRISMA_LOG_QUERIES === 'true'
  ? ['query', 'warn']
  : ['warn'];
const basePrisma = new PrismaClient({
  log: [
    ...prismaLogLevels.map((level) => ({ emit: 'stdout', level })),
    { emit: 'event', level: 'query' }
  ]
});
basePrisma.$on('query', (event) => {
  const durationMs = Number(event.duration || 0);
  if (durationMs < slowQueryThresholdMs) return;
  const statement = String(event.query || '')
    .replace(/'(?:''|[^'])*'/g, "'?'" )
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\s+/g, ' ')
    .trim();
  console.warn('[SLOW SQL SHAPE]', JSON.stringify({
    durationMs,
    fingerprint: createHash('sha256').update(statement).digest('hex').slice(0, 16),
    statement: statement.slice(0, 240)
  }));
});
let prisma = basePrisma;

// Keep the single Prisma pool alive across PostgreSQL restarts. Prisma reconnects
// on demand; this probe re-establishes readiness before the next user request.
let reconnectTimer = null;
let reconnectAttempt = 0;
let reconnecting = false;
function scheduleReconnect() {
  if (reconnecting || reconnectTimer || process.env.NODE_ENV === 'test') return;
  reconnecting = true;
  const delay = Math.min(60000, 1000 * (2 ** Math.min(reconnectAttempt, 6)));
  reconnectAttempt += 1;
  console.warn(`PostgreSQL reconnect attempt ${reconnectAttempt} scheduled in ${delay}ms.`);
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    try {
      await prisma.$connect();
      await prisma.$queryRaw`SELECT 1`;
      ready = true;
      connectedAt = new Date();
      lastError = '';
      reconnectAttempt = 0;
      console.info('PostgreSQL reconnection succeeded.');
    } catch (error) {
      lastError = error.message || String(error);
      console.error(`PostgreSQL reconnect attempt ${reconnectAttempt} failed: ${lastError}`);
      reconnecting = false;
      scheduleReconnect();
      return;
    }
    reconnecting = false;
  }, delay);
  if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
}
function reportDatabaseQueryFailure(model, operation, error) {
  if (!isDatabaseConnectionError(error)) return;
  ready = false;
  lastError = error.message || String(error);
  console.error(`PostgreSQL query failed (${model || 'raw'}.${operation || 'query'}): ${lastError}`);
  scheduleReconnect();
}

if (typeof basePrisma.$extends === 'function') {
  prisma = basePrisma.$extends({ query: { $allOperations: async ({ model, operation, args, query }) => {
    const startedAt = Date.now();
    let status = 'success';
    let errorCode = '';
    try {
      return await query(args);
    } catch (error) {
      status = 'error';
      errorCode = error.code || '';
      reportDatabaseQueryFailure(model, operation, error);
      throw error;
    } finally {
      const durationMs = Date.now() - startedAt;
      if (durationMs >= slowQueryThresholdMs) console.warn('[SLOW QUERY]', JSON.stringify({ durationMs, thresholdMs: slowQueryThresholdMs, model: model || 'raw', operation }));
      if (process.env.DATABASE_PERF_LOGS === 'true') console.info('[DATABASE_QUERY]', JSON.stringify({ durationMs, model: model || 'raw', operation, status, errorCode, scanRequestId: databasePerfContext.getStore()?.scanRequestId || '' }));
    }
  } } });
} else if (typeof basePrisma.$use === 'function') {
  basePrisma.$use(async (params, next) => {
    const startedAt = Date.now();
    try { return await next(params); }
    catch (error) { reportDatabaseQueryFailure(params.model, params.action, error); throw error; }
    finally {
      const durationMs = Date.now() - startedAt;
      if (durationMs >= slowQueryThresholdMs) console.warn('[SLOW QUERY]', JSON.stringify({ durationMs, thresholdMs: slowQueryThresholdMs, model: params.model || 'raw', operation: params.action }));
      if (process.env.DATABASE_PERF_LOGS === 'true') console.info('[DATABASE_QUERY]', JSON.stringify({ durationMs, model: params.model || 'raw', operation: params.action }));
    }
  });
}

// A transaction client follows adapter calls across awaits without changing the
// public Prisma client used by existing direct-query services.
const transactionContext = new AsyncLocalStorage();
const databasePerfContext = new AsyncLocalStorage();

function runWithDatabasePerfContext(scanRequestId, work) {
  return databasePerfContext.run({ scanRequestId: String(scanRequestId || '') }, work);
}

function getPrismaClient() {
  return transactionContext.getStore()?.client || prisma;
}

function inDatabaseTransaction() {
  return Boolean(transactionContext.getStore());
}

function retryableTransactionError(error) {
  return error?.code === 'P2034'
    || /transaction failed due to a write conflict or a deadlock/i.test(String(error?.message || ''));
}

async function withDatabaseTransaction(work, options = {}) {
  if (inDatabaseTransaction()) return work(getPrismaClient());
  const attempts = options.attempts || 5;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const afterCommit = [];
    try {
      const result = await prisma.$transaction(
        (client) => transactionContext.run({ client, afterCommit }, () => work(client)),
        { isolationLevel: options.isolationLevel || Prisma.TransactionIsolationLevel.Serializable, maxWait: 10000, timeout: options.timeout || 30000 }
      );
      for (const callback of afterCommit) {
        try { await callback(); } catch (error) { console.error('Post-commit callback failed:', error); }
      }
      return result;
    } catch (error) {
      // Retry the entire read/modify/write against a fresh serializable snapshot.
      // The callback must contain database work only, never external side effects.
      if (!retryableTransactionError(error) || attempt === attempts - 1) throw error;
      console.warn('[DATABASE_TRANSACTION_RETRY]', JSON.stringify({
        attempt: attempt + 1,
        maxAttempts: attempts,
        code: error.code || '',
        conflict: error.code === 'P2034' || /serialization/i.test(String(error.message || ''))
      }));
      await new Promise((resolve) => setTimeout(resolve, Math.min(500, 50 * (2 ** attempt))));
    }
  }
}

function afterDatabaseCommit(callback) {
  if (typeof callback !== 'function') return;
  const context = transactionContext.getStore();
  if (context) context.afterCommit.push(callback);
  else return callback();
}

let ready = false;
let lastError = '';
let connectedAt = null;
let connectPromise = null;

function hasDatabaseUrl() {
  resolvedDatabaseUrl = applyResolvedDatabaseUrl();
  return Boolean(resolvedDatabaseUrl.url);
}

function databaseUrlSource() {
  resolvedDatabaseUrl = applyResolvedDatabaseUrl();
  return resolvedDatabaseUrl.source;
}

async function connectDatabase() {
  if (ready) return true;
  if (connectPromise) return connectPromise;
  if (!hasDatabaseUrl()) {
    ready = false;
    lastError = `PostgreSQL connection is not configured. Set one of: ${acceptedDatabaseEnvVars().join(', ')}.`;
    throw new Error(lastError);
  }
  connectPromise = (async () => {
    const maxAttempts = 4;
    const startedAt = Date.now();
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          await prisma.$connect();
          await prisma.$queryRaw`SELECT 1`;
          ready = true;
          lastError = '';
          connectedAt = new Date();
          console.info('[DATABASE_CONNECT]', JSON.stringify({ durationMs: Date.now() - startedAt, attempt, status: 'connected' }));
          try {
            const [pool] = await prisma.$queryRaw`SELECT current_setting('max_connections')::int AS max_connections, count(*)::int AS current_connections FROM pg_stat_activity`;
            console.info('[DATABASE_POOL]', JSON.stringify({
              currentConnections: Number(pool?.current_connections || 0),
              maxConnections: Number(pool?.max_connections || 0),
              clientPoolLimit: Number(new URL(resolvedDatabaseUrl.url).searchParams.get('connection_limit') || 0)
            }));
          } catch (poolError) {
            console.warn('[DATABASE_POOL]', JSON.stringify({ status: 'unavailable', code: poolError.code || '' }));
            if (isDatabaseConnectionError(poolError)) throw poolError;
          }
          return true;
        } catch (error) {
          ready = false;
          lastError = error.message || String(error);
          if (!isDatabaseConnectionError(error) || attempt === maxAttempts) throw error;
          const delayMs = Math.min(4000, 500 * (2 ** (attempt - 1)));
          console.warn('[DATABASE_CONNECT_RETRY]', JSON.stringify({ attempt, maxAttempts, delayMs, code: error.code || '' }));
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
      return false;
    } catch (error) {
      console.error('[DATABASE_CONNECT]', JSON.stringify({ durationMs: Date.now() - startedAt, status: 'failed', code: error.code || '' }));
      throw error;
    } finally {
      connectPromise = null;
    }
  })();
  return connectPromise;
}

async function disconnectDatabase() {
  ready = false;
  await prisma.$disconnect();
}

function markDatabaseUnavailable(error, options = {}) {
  ready = false;
  lastError = error.message || String(error);
  if (options.reconnect !== false) scheduleReconnect();
}

function isDatabaseReady() {
  return ready;
}

function databaseHealthDetails() {
  const mode = String(process.env.CONNECTION_MODE || process.env.DAKSH_CONNECTION_MODE || '').trim().toUpperCase();
  return {
    activeDatabase: mode === 'LOCAL' ? 'local-postgresql' : 'railway-postgresql',
    activeDatabaseUrl: maskDatabaseUrl(resolvedDatabaseUrl.url),
    configuredDatabaseEnvVar: databaseUrlSource(),
    databaseProvider: 'postgresql',
    databaseConnectedAt: connectedAt ? connectedAt.toISOString() : '',
    databaseLastError: lastError
  };
}

module.exports = {
  Prisma,
  prisma,
  getPrismaClient,
  inDatabaseTransaction,
  withDatabaseTransaction,
  afterDatabaseCommit,
  connectDatabase,
  disconnectDatabase,
  markDatabaseUnavailable,
  isDatabaseReady,
  databaseHealthDetails,
  databaseUrlSource,
  retryableTransactionError,
  runWithDatabasePerfContext,
  acceptedDatabaseEnvVars,
  maskDatabaseUrl
};
