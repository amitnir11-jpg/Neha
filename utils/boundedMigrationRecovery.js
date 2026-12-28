'use strict';

const MIGRATION = '20261226123000_bounded_permanent_dealer_cleanup';
const MAX_ROLLBACKS = 2;

function cleanDiagnostic(value) {
  return String(value || '(no recorded SQL error; migration process may have stopped)')
    .replace(/postgres(?:ql)?:\/\/[^\s'"<>]+/gi, '[redacted database URL]')
    .slice(0, 3000);
}

// Only the named, idempotent DDL migration is eligible. Prisma's resolve
// command changes migration history, not dealer/customer records. All existing
// statements are CREATE OR REPLACE and the retry is atomic; never mark applied.
async function recoverBoundedCleanupMigration({ migration, runPrismaCli, prisma, logger = console }) {
  if (migration.code === 0 || !/\bP3009\b/.test(migration.output || '') ||
      !String(migration.output).includes(MIGRATION)) return migration;

  const rows = await prisma.$queryRaw`
    SELECT migration_name, logs, rolled_back_at
    FROM "_prisma_migrations"
    WHERE finished_at IS NULL
      AND (rolled_back_at IS NULL OR migration_name = ${MIGRATION})
    ORDER BY started_at DESC
  `;
  const failed = rows.filter(row => row.rolled_back_at == null);
  if (failed.length !== 1 || failed[0].migration_name !== MIGRATION) {
    logger.error('Cleanup migration recovery refused: migration history contains unexpected unfinished entries.');
    return migration;
  }

  logger.warn('Original cleanup migration failure: ' + cleanDiagnostic(failed[0].logs));
  if (rows.filter(row => row.migration_name === MIGRATION && row.rolled_back_at != null).length >= MAX_ROLLBACKS) {
    logger.error('Cleanup migration recovery retry limit reached; inspect PostgreSQL migration error before another attempt.');
    return migration;
  }

  logger.warn('Recovering failed DDL-only migration ' + MIGRATION + ' by marking it rolled back and reapplying.');
  const resolved = await runPrismaCli(['migrate', 'resolve', '--rolled-back', MIGRATION]);
  if (resolved.code !== 0) {
    throw new Error('Could not resolve the failed cleanup migration: ' + cleanDiagnostic(resolved.output));
  }
  const retry = await runPrismaCli(['migrate', 'deploy']);
  if (retry.code !== 0) logger.error('Cleanup migration retry failed: ' + cleanDiagnostic(retry.output));
  return retry;
}

module.exports = { MIGRATION, recoverBoundedCleanupMigration };
