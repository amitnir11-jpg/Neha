const crypto = require('crypto');
const Dealer = require('../models/Dealer');
const User = require('../models/User');
const UserDealerMapping = require('../models/UserDealerMapping');
const registry = require('../models/registry');
const { Prisma, getPrismaClient, withDatabaseTransaction } = require('./prisma');

// Explicitly ordered so transfer and scan references are removed before audit
// parents and the dealer account. Shared rows survive because every operation
// uses the exact dealer code resolved from the immutable dealer database ID.
const DEALER_DATA_MODELS = [
  'OfflineQueue', 'ExcelStockUploadBatch', 'DealerStock', 'BinTransferHistory',
  // These tables carry centralBinId foreign keys into Bin. Delete every
  // referencing dealer row before deleting its Bin Master rows.
  'AuditCountEvent', 'Inventory', 'Scan', 'PartBinLocation',
  'LocalPartEntry', 'MasterPart', 'MasterCatalogue',
  'PartPriceHistory', 'DuplicateScanLog', 'DeletedScanLog', 'VerificationLog',
  'RejectedScan', 'FailedScan', 'BluetoothScanLog', 'ScannerLog',
  'ScannerSession', 'BluetoothDevice', 'Device', 'BinLabelPrintLog',
  'ReportSnapshot', 'ReportFilterSetting', 'Setting', 'SyncLog',
  'AuditRestoreLog', 'AuditLog', 'ScanAuditLog', 'Audit', 'Bin'
];

const COUNT_GROUPS = {
  scanRecords: ['Inventory', 'Scan'],
  deletedAndDuplicateScanRecords: ['DeletedScanLog', 'DuplicateScanLog'],
  upiRecords: ['Inventory'],
  binsAndLocations: ['Bin', 'PartBinLocation'],
  binTransfers: ['BinTransferHistory'],
  dealerStockUploads: ['DealerStock'],
  localPartEntries: ['LocalPartEntry'],
  masterPartRows: ['MasterPart'],
  mobileSyncRecords: ['OfflineQueue', 'SyncLog', 'BluetoothScanLog', 'ScannerLog', 'ScannerSession'],
  devices: ['Device', 'BluetoothDevice'],
  reportCacheAndPreferences: ['ReportSnapshot', 'ReportFilterSetting'],
  auditAndOperationalLogs: ['Audit', 'AuditLog', 'AuditRestoreLog', 'ScanAuditLog', 'VerificationLog', 'RejectedScan', 'FailedScan', 'BinLabelPrintLog'],
  auditCountEvents: ['AuditCountEvent'],
  stockUploadBatches: ['ExcelStockUploadBatch'],
  priceHistory: ['PartPriceHistory'],
  settings: ['Setting']
};

class CleanupError extends Error {
  constructor(message, status = 400, code = 'CLEANUP_INVALID') {
    super(message);
    this.name = 'CleanupError';
    this.status = status;
    this.code = code;
  }
}

function cleanCode(value) {
  return String(value || '').trim().toUpperCase();
}

function stableCounts(counts) {
  return Object.fromEntries(Object.keys(counts).sort().map((key) => [key, counts[key]]));
}

async function mapWithConcurrency(items, concurrency, worker) {
  const values = Array.isArray(items) ? items : [];
  const limit = Math.max(1, Math.min(values.length || 1, Number(concurrency) || 1));
  const results = new Array(values.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (nextIndex < values.length) {
      const index = nextIndex++;
      results[index] = await worker(values[index], index);
    }
  }));
  return results;
}

function cleanupSecret() {
  return String(process.env.DEALER_CLEANUP_HMAC_SECRET || process.env.JWT_SECRET || '');
}

function makePreviewToken({ dealerId, dealerCode, counts, issuedAt = Date.now() }) {
  const secret = cleanupSecret();
  if (secret.length < 24) throw new CleanupError('Permanent cleanup is disabled until a strong JWT_SECRET or DEALER_CLEANUP_HMAC_SECRET is configured.', 503, 'CLEANUP_SECRET_MISSING');
  const payload = Buffer.from(JSON.stringify({
    dealerId: String(dealerId),
    dealerCode: cleanCode(dealerCode),
    countSignature: JSON.stringify(stableCounts(counts.perTable)),
    issuedAt
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyPreviewToken(token, { dealerId, dealerCode, counts }) {
  const [payload, signature, extra] = String(token || '').split('.');
  const secret = cleanupSecret();
  if (!payload || !signature || extra || secret.length < 24) throw new CleanupError('Preview expired. Preview the dealer again before cleanup.', 409, 'CLEANUP_PREVIEW_REQUIRED');
  const expected = crypto.createHmac('sha256', secret).update(payload).digest();
  let actual;
  try { actual = Buffer.from(signature, 'base64url'); } catch (_error) { actual = Buffer.alloc(0); }
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    throw new CleanupError('Preview expired. Preview the dealer again before cleanup.', 409, 'CLEANUP_PREVIEW_REQUIRED');
  }
  let claims;
  try { claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch (_error) { claims = null; }
  if (!claims || Date.now() - Number(claims.issuedAt) > 10 * 60 * 1000 || Number(claims.issuedAt) > Date.now() + 30000
    || String(claims.dealerId) !== String(dealerId) || cleanCode(claims.dealerCode) !== cleanCode(dealerCode)
    || claims.countSignature !== JSON.stringify(stableCounts(counts.perTable))) {
    throw new CleanupError('Dealer records changed or preview expired. Preview the dealer again before cleanup.', 409, 'CLEANUP_PREVIEW_STALE');
  }
  return true;
}

async function findDealerById(dealerId) {
  const id = String(dealerId || '').trim();
  if (!id) throw new CleanupError('Select a dealer by database ID.', 400, 'DEALER_ID_REQUIRED');
  const dealer = await Dealer.findOne({ _id: id }).lean();
  if (!dealer) throw new CleanupError('The selected dealer no longer exists.', 404, 'DEALER_NOT_FOUND');
  return dealer;
}

async function boundCleanupQueries(client, statementTimeout = '20s') {
  await client.$queryRaw(Prisma.sql`SELECT set_config('lock_timeout', '3s', true)`);
  await client.$queryRaw(Prisma.sql`SELECT set_config('statement_timeout', ${statementTimeout}, true)`);
}

async function boundedImpactCounts(code) {
  return withDatabaseTransaction(async client => {
    await boundCleanupQueries(client, '15s');
    return impactCounts(code);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30000, attempts: 1 });
}

async function impactCounts(dealerCode) {
  const code = cleanCode(dealerCode);
  if (!code) throw new CleanupError('Dealer code is missing from the selected dealer record.', 409, 'DEALER_CODE_MISSING');
  const perTableEntries = await mapWithConcurrency(DEALER_DATA_MODELS, 6, async (name) => {
    if (name === 'LocalPartEntry') {
      return [name, await getPrismaClient().localPartEntry.count({ where: { dealerCode: code } })];
    }
    if (name === 'ExcelStockUploadBatch') {
      return [name, await getPrismaClient().excelStockUploadBatch.count({ where: { dealerCode: code } })];
    }
    const Model = registry[name];
    if (!Model || typeof Model.countDocuments !== 'function') throw new Error(`Cleanup model is unavailable: ${name}`);
    return [name, await Model.countDocuments({ dealerCode: code })];
  });
  const perTable = Object.fromEntries(perTableEntries);
  perTable.UserDealerMapping = await UserDealerMapping.countDocuments({ $or: [{ dealerCode: code }, { dealerId: code }] });
  perTable.uniqueParts = await uniquePartCount(code);
  perTable.uniqueUpiRecords = await registry.Inventory.countDocuments({ dealerCode: code, upiCode: { $nin: [null, ''] } });
  const groups = Object.fromEntries(Object.entries(COUNT_GROUPS).map(([group, models]) => [
    group,
    models.reduce((sum, model) => sum + Number(perTable[model] || 0), 0)
  ]));
  groups.linkedUsers = (await UserDealerMapping.distinct('userId', { $or: [{ dealerCode: code }, { dealerId: code }] })).filter(Boolean).length;
  groups.uniqueParts = perTable.uniqueParts;
  groups.uniqueUpiRecords = perTable.uniqueUpiRecords;
  groups.totalOperationalRecords = Object.entries(perTable)
    .filter(([key]) => !['uniqueParts', 'uniqueUpiRecords'].includes(key))
    .reduce((sum, [, value]) => sum + Number(value || 0), 0);
  return { perTable, ...groups };
}

async function uniquePartCount(dealerCode) {
  const client = getPrismaClient();
  const rows = await client.$queryRaw(Prisma.sql`
    SELECT COUNT(DISTINCT COALESCE(
      NULLIF("normalizedPartNumber", ''),
      NULLIF("partNumber", '')
    ))::int AS count
    FROM "inventories"
    WHERE "dealerCode" = ${cleanCode(dealerCode)}
  `);
  return Number(rows?.[0]?.count || 0);
}

async function previewDealer(dealerId) {
  const dealer = await findDealerById(dealerId);
  const dealerCode = cleanCode(dealer.dealerCode);
  if (!dealerCode) throw new CleanupError('Dealer record has no dealer code; cleanup is blocked.', 409, 'DEALER_CODE_MISSING');
  const persistedDealer = await getPrismaClient().dealer.findUnique({ where: { id: String(dealer._id || dealer.id) }, select: { cleanupStatus: true } });
  if (persistedDealer?.cleanupStatus === 'DELETING') {
    await withDatabaseTransaction(async (client) => {
      await boundCleanupQueries(client, '10s');
      await client.$queryRaw(Prisma.sql`SELECT id FROM dealers WHERE id = ${String(dealer._id || dealer.id)} FOR UPDATE`);
      await recoverStaleCleanupLock(client, String(dealer._id || dealer.id), dealerCode);
    }, { timeout: 15000, attempts: 1 });
  }
  const currentDealer = await getPrismaClient().dealer.findUnique({ where: { id: String(dealer._id || dealer.id) }, select: { cleanupStatus: true } });
  if (currentDealer?.cleanupStatus === 'DELETING') throw new CleanupError('This dealer is already locked for cleanup. Wait for the current cleanup to finish, then preview again.', 423, 'DEALER_CLEANUP_LOCKED');
  const tombstone = await getPrismaClient().deletedDealer.findUnique({ where: { targetDealerCode: dealerCode }, select: { id: true } });
  const counts = await boundedImpactCounts(dealerCode);
  return {
    dealer: { id: String(dealer._id || dealer.id), dealerCode, dealerName: String(dealer.dealerName || dealer.name || dealerCode), alreadyRetired: Boolean(tombstone) },
    counts,
    previewToken: makePreviewToken({ dealerId: dealer._id || dealer.id, dealerCode, counts })
  };
}

async function removeDealerFromUsers(code, client = getPrismaClient()) {
  const dealerCode = cleanCode(code);
  if (!dealerCode) return 0;
  const [result] = await client.$queryRaw(Prisma.sql`
    WITH candidates AS (
      SELECT u.id, u."dealerCode", u.data,
        CASE jsonb_typeof(u.data->'dealerAccess')
          WHEN 'array' THEN COALESCE((
            SELECT jsonb_agg(access_item)
            FROM jsonb_array_elements(u.data->'dealerAccess') AS access_values(access_item)
            WHERE jsonb_typeof(access_item) <> 'string'
              OR upper(btrim(access_item #>> '{}')) <> ${dealerCode}
          ), '[]'::jsonb)
          WHEN 'string' THEN to_jsonb(array_to_string(ARRAY(
            SELECT access_code
            FROM unnest(regexp_split_to_array(upper(u.data->>'dealerAccess'), '[,;[:space:]]+')) AS access_codes(access_code)
            WHERE access_code <> ${dealerCode}
          ), ','))
          ELSE '[]'::jsonb
        END AS remaining_access
      FROM users u
      WHERE upper(COALESCE(NULLIF(u."dealerCode", ''), NULLIF(u.data->>'dealerCode', ''), u.data->>'activeDealerId', '')) = ${dealerCode}
        OR dealer_cleanup_json_access_has(to_jsonb(u), ${dealerCode})
    ), updated AS (
      UPDATE users u
      SET "dealerCode" = CASE
            WHEN upper(COALESCE(u."dealerCode", '')) = ${dealerCode} THEN NULL
            ELSE u."dealerCode"
          END,
          data = jsonb_set(
            jsonb_set(
              jsonb_set(c.data, '{dealerAccess}', c.remaining_access, true),
              '{dealerCode}', CASE
                WHEN upper(COALESCE(c.data->>'dealerCode', '')) = ${dealerCode} THEN to_jsonb(''::text)
                ELSE COALESCE(c.data->'dealerCode', to_jsonb(''::text))
              END, true
            ),
            '{activeDealerId}', CASE
              WHEN upper(COALESCE(c.data->>'activeDealerId', '')) = ${dealerCode} THEN to_jsonb(''::text)
              ELSE COALESCE(c.data->'activeDealerId', to_jsonb(''::text))
            END, true
          )
      FROM candidates c
      WHERE u.id = c.id
      RETURNING u.id
    )
    SELECT COUNT(*)::int AS count FROM updated
  `);
  return Number(result?.count || 0);
}

async function deleteDealerDataRows(code, reportProgress = () => {}) {
  const counts = {};
  // The bin transfer table is cleared before its source inward scans. The
  // remaining order puts audit children before audits and audits before Dealer.
  for (const name of DEALER_DATA_MODELS) {
    reportProgress({ stage: 'DELETE_TABLE', table: name, completedTables: Object.keys(counts).length, totalTables: DEALER_DATA_MODELS.length });
    const started = Date.now();
    try {
    if (name === 'LocalPartEntry') {
      const result = await getPrismaClient().localPartEntry.deleteMany({ where: { dealerCode: code } });
      counts[name] = Number(result.count || 0);
      continue;
    }
    if (name === 'ExcelStockUploadBatch') {
      const result = await getPrismaClient().excelStockUploadBatch.deleteMany({ where: { dealerCode: code } });
      counts[name] = Number(result.count || 0);
      continue;
    }
    if (name === 'Bin') {
      // The ordinary Bin model routes deletions through CentralBinService,
      // which writes a ScanAuditLog row. Permanent cleanup has already locked
      // this dealer, so that audit insert is correctly rejected by the DB
      // guard. Use the transaction's Prisma delegate here; the cleanup audit
      // records the whole operation and the guarded DELETE is permitted.
      counts[name] = await deleteBinRowsForCleanup(code);
      continue;
    }
    const result = await registry[name].deleteMany({ dealerCode: code });
    counts[name] = Number(result.deletedCount || 0);
    } finally { console.info('[dealer-cleanup] table', { dealerCode: code, table: name, rows: counts[name] ?? null, durationMs: Date.now() - started }); }
  }
  const mappingResult = await UserDealerMapping.deleteMany({ $or: [{ dealerCode: code }, { dealerId: code }] });
  counts.UserDealerMapping = Number(mappingResult.deletedCount || 0);
  return counts;
}

// Recover abandoned jobs only after a grace period, while holding the dealer row lock.
// Never unlock an active cleanup based on elapsed time alone.
const STALE_CLEANUP_LOCK_MS = 4 * 60 * 1000;

async function recoverStaleCleanupLock(client, dealerId, dealerCode, now = Date.now()) {
  const current = await client.dealer.findUnique({ where: { id: String(dealerId) }, select: { id: true, dealerCode: true, cleanupStatus: true } });
  if (!current || cleanCode(current.dealerCode) !== cleanCode(dealerCode) || current.cleanupStatus !== 'DELETING') return false;
  const running = await client.permanentDealerCleanupAudit.findFirst({
    where: { targetDealerId: String(dealerId), status: 'RUNNING' },
    orderBy: { startedAt: 'desc' }
  });
  if (running && now - new Date(running.startedAt).getTime() < STALE_CLEANUP_LOCK_MS) return false;
  await client.dealer.update({ where: { id: String(dealerId) }, data: { cleanupStatus: null } });
  if (running) {
    await client.permanentDealerCleanupAudit.update({
      where: { jobId: running.jobId },
      data: {
        status: 'FAILED',
        errorMessage: 'Cleanup lock expired before the operation completed. No partial dealer deletion was committed.',
        completedAt: new Date(now)
      }
    });
  }
  console.warn('[dealer-cleanup] recovered stale cleanup lock', { dealerId: String(dealerId), dealerCode: cleanCode(dealerCode), jobId: running?.jobId || '' });
  return true;
}

async function deleteBinRowsForCleanup(code, client = getPrismaClient()) {
  await client.$queryRaw(Prisma.sql`SELECT daksh_prepare_permanent_bin_cleanup(${code})::text AS verified`);
  const result = await client.bin.deleteMany({ where: { dealerCode: code } });
  return Number(result.count || 0);
}

function actorSnapshot(actor = {}) {
  return {
    actorUserId: String(actor.id || actor._id || ''),
    actorUsername: String(actor.username || ''),
    actorName: String(actor.name || actor.username || ''),
    actorRole: String(actor.role || '')
  };
}

function assertCleanupConfirmation({ actor, confirmed }) {
  if (!actorSnapshot(actor).actorUserId || String(actor.role || '').toLowerCase() !== 'super_admin') {
    throw new CleanupError('Only a Super Admin may permanently clean up a dealer.', 403, 'SUPER_ADMIN_REQUIRED');
  }
  if (confirmed !== true) {
    throw new CleanupError('Confirm that you want to permanently delete the selected dealer data.', 400, 'CLEANUP_CONFIRMATION_REQUIRED');
  }
}

async function runDealerCleanup(input) {
  const {
    dealerId, previewToken, operation, actor, requestIp,
    confirmed, requestId, onProgress
  } = input || {};
  const reportProgress = progress => { if (typeof onProgress === 'function') onProgress(progress); };
  if (!['DELETE_DATA', 'DELETE_DEALER'].includes(operation)) throw new CleanupError('Unknown cleanup operation.', 400, 'CLEANUP_OPERATION_INVALID');
  assertCleanupConfirmation({ actor, confirmed });
  const freshActor = await User.findOne({ _id: actor?.id || actor?._id }).lean();
  if (!freshActor || String(freshActor.role || '').toLowerCase() !== 'super_admin' || freshActor.active === false || freshActor.isActive === false || freshActor.approved === false) {
    throw new CleanupError('An active Super Admin account is required.', 403, 'SUPER_ADMIN_REQUIRED');
  }
  const dealer = await findDealerById(dealerId);
  const dealerCode = cleanCode(dealer.dealerCode);
  const dealerName = String(dealer.dealerName || dealer.name || dealerCode);
  reportProgress({ stage: 'CHECKING_SCOPE' });
  const initialCounts = await boundedImpactCounts(dealerCode);
  verifyPreviewToken(previewToken, { dealerId: dealer._id || dealer.id, dealerCode, counts: initialCounts });
  const jobId = requestId || crypto.randomUUID();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) throw new CleanupError('Invalid cleanup request ID.', 400, 'CLEANUP_REQUEST_ID');
  const actorInfo = actorSnapshot(actor);
  let locked = false;

  try {
    // This lock transaction drains in-flight DB writes via the dealer row lock
    // and the migration's BEFORE INSERT/UPDATE guards.
    reportProgress({ stage: 'LOCKING_DEALER' });
    const lockedContext = await withDatabaseTransaction(async (client) => {
      await boundCleanupQueries(client);
      const rows = await client.$queryRaw(Prisma.sql`
        SELECT id, "dealerCode"
        FROM dealers
        WHERE id = ${String(dealer._id || dealer.id)}
          AND upper("dealerCode") = ${dealerCode}
        FOR UPDATE
      `);
      if (!rows.length) throw new CleanupError('Selected dealer ID/code changed; preview again.', 409, 'DEALER_IDENTITY_CHANGED');
      const statusRows = await client.$queryRaw(Prisma.sql`SELECT "cleanupStatus" FROM dealers WHERE id = ${String(dealer._id || dealer.id)}`);
      if (statusRows[0]?.cleanupStatus === 'DELETING') throw new CleanupError('This dealer is already locked for cleanup.', 423, 'DEALER_CLEANUP_LOCKED');
      const tombstone = await client.deletedDealer.findUnique({ where: { targetDealerCode: dealerCode }, select: { id: true } });
      if (tombstone && operation !== 'DELETE_DEALER') {
        throw new CleanupError('This dealer code is retired. Permanently delete the remaining dealer record and its data.', 410, 'DEALER_RETIRED');
      }
      await client.dealer.update({ where: { id: String(dealer._id || dealer.id) }, data: { cleanupStatus: 'DELETING' } });
      const lockedCounts = await impactCounts(dealerCode);
      if (JSON.stringify(stableCounts(lockedCounts.perTable)) !== JSON.stringify(stableCounts(initialCounts.perTable))) {
        throw new CleanupError('Dealer data changed after preview. No data was deleted; preview again.', 409, 'CLEANUP_PREVIEW_STALE');
      }
      await client.permanentDealerCleanupAudit.create({
        data: {
          jobId,
          targetDealerId: String(dealer._id || dealer.id),
          targetDealerCode: dealerCode,
          targetDealerName: dealerName,
          operation,
          status: 'RUNNING',
          reason: operation === 'DELETE_DEALER' ? 'Super Admin confirmed dealer and data deletion.' : 'Super Admin confirmed dealer data deletion.',
          ...actorInfo,
          backupReference: '',
          backupRestoreTested: false,
          requestIp: String(requestIp || '').slice(0, 128),
          recordCounts: lockedCounts,
          startedAt: new Date()
        }
      });
      return { counts: lockedCounts };
    }, { timeout: 45000, attempts: 1 });
    locked = true;

    const result = await withDatabaseTransaction(async (client) => {
      await boundCleanupQueries(client);
      // Keep the dealer row locked for the full cleanup. The cleanupStatus
      // write above blocks new dealer operations; this lock also serializes
      // competing cleanup submissions while avoiding serializable snapshot
      // conflicts with unrelated application reads and writes.
      const lockedRows = await client.$queryRaw(Prisma.sql`
        SELECT id, "dealerCode"
        FROM dealers
        WHERE id = ${String(dealer._id || dealer.id)}
          AND upper("dealerCode") = ${dealerCode}
          AND "cleanupStatus" = 'DELETING'
        FOR UPDATE
      `);
      if (!lockedRows.length) throw new CleanupError('Dealer cleanup lock was lost; cleanup stopped.', 409, 'CLEANUP_LOCK_LOST');
      const current = await client.dealer.findUnique({ where: { id: String(dealer._id || dealer.id) }, select: { id: true, dealerCode: true, cleanupStatus: true } });
      if (!current || cleanCode(current.dealerCode) !== dealerCode || current.cleanupStatus !== 'DELETING') throw new CleanupError('Dealer cleanup lock was lost; cleanup stopped.', 409, 'CLEANUP_LOCK_LOST');
      const nowCounts = await impactCounts(dealerCode);
      if (JSON.stringify(stableCounts(nowCounts.perTable)) !== JSON.stringify(stableCounts(lockedContext.counts.perTable))) {
        throw new CleanupError('Dealer data changed while cleanup was locked. Cleanup rolled back.', 409, 'CLEANUP_SCOPE_CHANGED');
      }
      await client.$queryRaw(Prisma.sql`SELECT set_config('app.dealer_cleanup_code', ${dealerCode}, true)`);
      reportProgress({ stage: 'REMOVING_ASSIGNMENTS' });
      const userReferencesCleared = await removeDealerFromUsers(dealerCode);
      const deletedCounts = await deleteDealerDataRows(dealerCode, reportProgress);
      reportProgress({ stage: 'VERIFYING' });
      const remaining = await impactCounts(dealerCode);
      if (remaining.totalOperationalRecords !== 0 || remaining.linkedUsers !== 0) {
        throw new CleanupError('Dealer cleanup verification found remaining scoped records; all changes were rolled back.', 409, 'CLEANUP_VERIFY_FAILED');
      }
      if (operation === 'DELETE_DEALER') {
        await client.deletedDealer.upsert({
          where: { targetDealerCode: dealerCode },
          update: {
            targetDealerId: String(dealer._id || dealer.id),
            targetDealerName: dealerName,
            deleteJobId: jobId
          },
          create: {
            targetDealerId: String(dealer._id || dealer.id),
            targetDealerCode: dealerCode,
            targetDealerName: dealerName,
            deleteJobId: jobId
          }
        });
        const removedDealer = await client.dealer.deleteMany({ where: { id: String(dealer._id || dealer.id), dealerCode } });
        if (removedDealer.count !== 1) throw new CleanupError('Dealer account was not removed; cleanup rolled back.', 409, 'DEALER_DELETE_FAILED');
      } else {
        await client.dealer.update({ where: { id: String(dealer._id || dealer.id) }, data: { cleanupStatus: null } });
      }
      await client.permanentDealerCleanupAudit.update({
        where: { jobId },
        data: { status: 'SUCCEEDED', recordCounts: { ...lockedContext.counts, deletedCounts, userReferencesCleared }, completedAt: new Date() }
      });
      return { deletedCounts, remaining, dealerDeleted: operation === 'DELETE_DEALER' };
    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      timeout: 90000,
      attempts: 1
    });
    reportProgress({ stage: 'COMMITTED' });
    return { jobId, dealerId: String(dealer._id || dealer.id), dealerCode, dealerName, ...result };
  } catch (error) {
    if (locked) {
      await withDatabaseTransaction(async (client) => {
        await boundCleanupQueries(client, '10s');
        const own = await client.permanentDealerCleanupAudit.findUnique({ where: { jobId }, select: { status: true } });
        if (own?.status !== 'RUNNING') return;
        await client.dealer.updateMany({
          where: { id: String(dealer._id || dealer.id), dealerCode, cleanupStatus: 'DELETING' },
          data: { cleanupStatus: null }
        });
        await client.permanentDealerCleanupAudit.updateMany({
          where: { jobId },
          data: { status: 'FAILED', errorMessage: String(error.message || error).slice(0, 2000), completedAt: new Date() }
        });
      }, { timeout: 15000, attempts: 1 }).catch((unlockError) => {
        console.error('[dealer-cleanup] lock recovery failed', { jobId, message: unlockError.message });
      });
    }
    reportProgress({ stage: 'FAILED' });
    console.error('[dealer-cleanup] failed', { dealerCode, jobId, code: error.code, message: error.message });
    throw error;
  }
}

module.exports = {
  CleanupError,
  DEALER_DATA_MODELS,
  COUNT_GROUPS,
  impactCounts,
  removeDealerFromUsers,
  previewDealer,
  makePreviewToken,
  verifyPreviewToken,
  deleteBinRowsForCleanup,
  recoverStaleCleanupLock,
  mapWithConcurrency,
  runDealerCleanup
};
