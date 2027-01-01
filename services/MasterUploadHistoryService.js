const { randomUUID } = require('crypto');
const { Prisma, prisma } = require('../services/prisma');

const CHUNK_SIZE = 400;
const ALLOWED_STATUSES = new Set(['INSERTED', 'UPDATED', 'SKIPPED', 'FAILED', 'DUPLICATE']);

function positiveInt(value, fallback, max) {
  const number = Number.parseInt(value, 10);
  return Number.isFinite(number) && number > 0 ? Math.min(number, max) : fallback;
}

function clean(value) {
  return String(value === undefined || value === null ? '' : value).trim();
}

async function recordMasterUpload({ uploadId, fileName, mode, user, summary, rows = [] }) {
  const id = clean(uploadId) || randomUUID();
  const counts = {
    total: Number(summary.fileRowsCount || rows.length || 0),
    inserted: Number(summary.insertedRowsCount || 0),
    updated: Number(summary.updatedRowsCount || 0),
    skipped: Number(summary.skippedRowsCount || 0),
    failed: Number(summary.failedRowsCount || 0),
    duplicate: Number(summary.duplicateRowsCount || 0),
    finalMaster: Number(summary.currentMasterRecordCount || summary.finalMasterRecordCount || 0)
  };
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "master_upload_batches"
        ("upload_id", "file_name", "mode", "status", "uploaded_by_user_id", "uploaded_by_name",
         "total_rows", "inserted_rows", "updated_rows", "skipped_rows", "failed_rows", "duplicate_rows", "final_master_count", "updated_at")
      VALUES
        (${id}, ${clean(fileName) || 'Unknown file'}, ${clean(mode) || 'add-missing'}, ${summary.uploadFailed ? 'FAILED' : (summary.blocked ? 'BLOCKED' : 'COMPLETED')},
         ${clean(user && (user.id || user._id || user.userId))}, ${clean(user && (user.name || user.username || user.email))},
         ${counts.total}, ${counts.inserted}, ${counts.updated}, ${counts.skipped}, ${counts.failed}, ${counts.duplicate}, ${counts.finalMaster}, NOW())
      ON CONFLICT ("upload_id") DO UPDATE SET
        "file_name" = EXCLUDED."file_name", "mode" = EXCLUDED."mode", "status" = EXCLUDED."status",
        "uploaded_by_user_id" = EXCLUDED."uploaded_by_user_id", "uploaded_by_name" = EXCLUDED."uploaded_by_name",
        "total_rows" = EXCLUDED."total_rows", "inserted_rows" = EXCLUDED."inserted_rows",
        "updated_rows" = EXCLUDED."updated_rows", "skipped_rows" = EXCLUDED."skipped_rows",
        "failed_rows" = EXCLUDED."failed_rows", "duplicate_rows" = EXCLUDED."duplicate_rows",
        "final_master_count" = EXCLUDED."final_master_count", "updated_at" = NOW()
    `);
    await tx.$executeRaw(Prisma.sql`DELETE FROM "master_upload_rows" WHERE "upload_id" = ${id}`);
    for (let offset = 0; offset < rows.length; offset += CHUNK_SIZE) {
      const values = rows.slice(offset, offset + CHUNK_SIZE).map((row) => {
        const uploaded = row.uploadedValues || {};
        const existing = row.existingValues || {};
        return Prisma.sql`(
          ${id}, ${Number(row.excelRowNumber || 0)}, ${clean(row.partNumber)}, ${clean(row.description)},
          ${clean(row.productCategory)}, ${clean(row.productGroup)}, ${clean(row.partSubGroup)}, ${clean(row.model)}, ${clean(row.manufacturingYear)},
          ${JSON.stringify(uploaded)}::jsonb, ${JSON.stringify(existing)}::jsonb,
          ${ALLOWED_STATUSES.has(row.status) ? row.status : 'FAILED'}, ${clean(row.reason)},
          ${row.duplicateOfRow ? Number(row.duplicateOfRow) : null}
        )`;
      });
      if (values.length) {
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO "master_upload_rows"
            ("upload_id", "excel_row_number", "part_number", "description", "product_category", "product_group", "part_sub_group", "model", "manufacturing_year", "uploaded_values", "existing_values", "status", "reason", "duplicate_of_row")
          VALUES ${Prisma.join(values)}
        `);
      }
    }
    const priceChanges = rows.flatMap((row) => {
      if (String(mode || '').toLowerCase() === 'moq-only') return [];
      if (!['INSERTED', 'UPDATED'].includes(row.status)) return [];
      const uploaded = row.uploadedValues || {};
      const existing = row.existingValues || {};
      const numeric = (value) => value === null || value === undefined || value === '' ? null : Number(value);
      const newMrp = numeric(uploaded.mrp);
      const newDlc = numeric(uploaded.dlc);
      const oldMrp = numeric(existing.mrp);
      const oldDlc = numeric(existing.dlc);
      const hasNewPrice = Number.isFinite(newMrp) || Number.isFinite(newDlc);
      const noExistingPrice = existing.mrp === null || existing.mrp === undefined
        ? (existing.dlc === null || existing.dlc === undefined)
        : false;
      const changed = noExistingPrice
        ? hasNewPrice
        : (Number.isFinite(newMrp) && newMrp !== oldMrp) || (Number.isFinite(newDlc) && newDlc !== oldDlc);
      if (!changed) return [];
      return [Prisma.sql`(
        ${id}, ${clean(fileName) || 'Unknown file'}, ${clean(row.partNumber)},
        ${Number.isFinite(oldMrp) ? oldMrp : null}, ${Number.isFinite(newMrp) ? newMrp : null},
        ${Number.isFinite(oldDlc) ? oldDlc : null}, ${Number.isFinite(newDlc) ? newDlc : null},
        ${clean(user && (user.name || user.username || user.email))}, ${JSON.stringify({ excelRowNumber: row.excelRowNumber, mode: clean(mode) })}::jsonb
      )`];
    });
    for (let offset = 0; offset < priceChanges.length; offset += CHUNK_SIZE) {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "master_price_change_history"
          ("upload_id", "source_file_name", "part_number", "old_mrp", "new_mrp", "old_dlc", "new_dlc", "changed_by", "details")
        VALUES ${Prisma.join(priceChanges.slice(offset, offset + CHUNK_SIZE))}
      `);
    }
    const retentionDays = positiveInt(process.env.MASTER_UPLOAD_HISTORY_RETENTION_DAYS, 365, 3650);
    await tx.$executeRaw(Prisma.sql`
      DELETE FROM "master_upload_batches"
      WHERE "created_at" < NOW() - (${retentionDays} * INTERVAL '1 day')
    `);
  }, { timeout: 300000 });
  return id;
}

async function listMasterUploads(query = {}) {
  const page = positiveInt(query.page, 1, 1000000);
  const limit = positiveInt(query.limit, 20, 100);
  const offset = (page - 1) * limit;
  const search = clean(query.search);
  const fromValue = clean(query.from);
  const toValue = clean(query.to);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(fromValue) ? fromValue : null;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(toValue) ? toValue : null;
  const status = clean(query.status).toUpperCase();
  const filters = [
    search ? Prisma.sql`("file_name" ILIKE ${`%${search}%`} OR "uploaded_by_name" ILIKE ${`%${search}%`} OR "upload_id" ILIKE ${`%${search}%`})` : null,
    ['COMPLETED', 'FAILED', 'BLOCKED'].includes(status) ? Prisma.sql`"status" = ${status}` : null,
    from ? Prisma.sql`"created_at" >= ${from}::date` : null,
    to ? Prisma.sql`"created_at" < (${to}::date + INTERVAL '1 day')` : null
  ].filter(Boolean);
  const filter = filters.length ? Prisma.sql`WHERE ${Prisma.join(filters, ' AND ')}` : Prisma.empty;
  const [items, totals] = await Promise.all([
    prisma.$queryRaw(Prisma.sql`
      SELECT "upload_id" AS "uploadId", "file_name" AS "fileName", "mode", "status",
        "uploaded_by_name" AS "uploadedBy", "total_rows" AS "totalRows", "inserted_rows" AS "insertedRows",
        "updated_rows" AS "updatedRows", "skipped_rows" AS "skippedRows", "failed_rows" AS "failedRows",
        "duplicate_rows" AS "duplicateRows", "final_master_count" AS "finalMasterCount", "created_at" AS "createdAt"
      FROM "master_upload_batches" ${filter}
      ORDER BY "created_at" DESC, "upload_id" DESC LIMIT ${limit} OFFSET ${offset}
    `),
    prisma.$queryRaw(Prisma.sql`SELECT COUNT(*)::int AS "total" FROM "master_upload_batches" ${filter}`)
  ]);
  return { items, page, limit, total: Number(totals[0] && totals[0].total || 0) };
}

function rowFilter(uploadId, query = {}) {
  const status = clean(query.status).toUpperCase();
  const search = clean(query.search);
  return Prisma.sql`WHERE "upload_id" = ${uploadId}
    ${ALLOWED_STATUSES.has(status) ? Prisma.sql`AND "status" = ${status}` : Prisma.empty}
    ${search ? Prisma.sql`AND ("part_number" ILIKE ${`%${search}%`} OR "description" ILIKE ${`%${search}%`} OR "reason" ILIKE ${`%${search}%`})` : Prisma.empty}`;
}

async function listMasterUploadRows(uploadId, query = {}) {
  const page = positiveInt(query.page, 1, 1000000);
  const limit = positiveInt(query.limit, 50, 200);
  const offset = (page - 1) * limit;
  const where = rowFilter(uploadId, query);
  const [rows, totals] = await Promise.all([
    prisma.$queryRaw(Prisma.sql`
      SELECT "id"::text AS "id", "excel_row_number" AS "excelRowNumber", "part_number" AS "partNumber", "description",
        "product_category" AS "productCategory", "product_group" AS "productGroup", "part_sub_group" AS "partSubGroup",
        "model", "manufacturing_year" AS "manufacturingYear", "uploaded_values" AS "uploadedValues",
        "existing_values" AS "existingValues", "status", "reason", "duplicate_of_row" AS "duplicateOfRow"
      FROM "master_upload_rows" ${where}
      ORDER BY "excel_row_number" ASC LIMIT ${limit} OFFSET ${offset}
    `),
    prisma.$queryRaw(Prisma.sql`SELECT COUNT(*)::int AS "total" FROM "master_upload_rows" ${where}`)
  ]);
  return { rows, page, limit, total: Number(totals[0] && totals[0].total || 0), totalPages: Math.ceil(Number(totals[0] && totals[0].total || 0) / limit) };
}

async function getMasterUpload(uploadId) {
  const rows = await prisma.$queryRaw(Prisma.sql`
    SELECT "upload_id" AS "uploadId", "file_name" AS "fileName", "mode", "status",
      "uploaded_by_name" AS "uploadedBy", "total_rows" AS "totalRows", "inserted_rows" AS "insertedRows",
      "updated_rows" AS "updatedRows", "skipped_rows" AS "skippedRows", "failed_rows" AS "failedRows",
      "duplicate_rows" AS "duplicateRows", "final_master_count" AS "finalMasterCount", "created_at" AS "createdAt"
    FROM "master_upload_batches" WHERE "upload_id" = ${uploadId} LIMIT 1
  `);
  return rows[0] || null;
}

async function listMasterPriceChanges(query = {}) {
  const page = positiveInt(query.page, 1, 1000000);
  const limit = positiveInt(query.limit, 50, 200);
  const offset = (page - 1) * limit;
  const search = clean(query.search);
  const fromValue = clean(query.from);
  const toValue = clean(query.to);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(fromValue) ? fromValue : null;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(toValue) ? toValue : null;
  const filter = Prisma.sql`WHERE ((${search} = '') OR "part_number" ILIKE ${`%${search}%`} OR "source_file_name" ILIKE ${`%${search}%`} OR "changed_by" ILIKE ${`%${search}%`})
    AND (${from}::date IS NULL OR "changed_at" >= ${from}::date)
    AND (${to}::date IS NULL OR "changed_at" < (${to}::date + INTERVAL '1 day'))`;
  const [rows, totals] = await Promise.all([
    prisma.$queryRaw(Prisma.sql`
      SELECT "id"::text AS "id", "upload_id" AS "uploadId", "source_file_name" AS "sourceFileName",
        "part_number" AS "partNumber", "old_mrp" AS "oldMrp", "new_mrp" AS "newMrp",
        "old_dlc" AS "oldDlc", "new_dlc" AS "newDlc", "changed_by" AS "changedBy", "changed_at" AS "changedAt", "details"
      FROM "master_price_change_history" ${filter}
      ORDER BY "changed_at" DESC, "id" DESC LIMIT ${limit} OFFSET ${offset}
    `),
    prisma.$queryRaw(Prisma.sql`SELECT COUNT(*)::int AS "total" FROM "master_price_change_history" ${filter}`)
  ]);
  const total = Number(totals[0] && totals[0].total || 0);
  return { rows, page, limit, total, totalPages: Math.ceil(total / limit) };
}

module.exports = { getMasterUpload, listMasterPriceChanges, listMasterUploads, listMasterUploadRows, recordMasterUpload };
