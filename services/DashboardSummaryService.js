const { Prisma } = require('@prisma/client');
const { getPrismaClient } = require('./prisma');
const { getPricesFromPartMaster, savedAuditPrice } = require('../utils/partMasterPrice');
const { summarizeAuditValuation } = require('../utils/auditValuation');
const { normalizePartNumber } = require('../utils/normalize');

const ACCEPTED = ['ACCEPTED', 'SUPERVISOR_APPROVED', 'OUTWARD_DONE'];
const ACTIVE = `
  lower(COALESCE(i."syncStatus", '')) = 'synced'
  AND upper(COALESCE(i."scanStatus", '')) IN (${ACCEPTED.map(value => `'${value}'`).join(', ')})
  AND i."isDeleted" = false AND i."deletedAt" IS NULL
  AND upper(COALESCE(i."scanType", i."type", i."movementType", i.data->>'scanType', i.data->>'type', 'INWARD')) <> 'VERIFICATION'
  AND COALESCE(lower(i.data->>'isDuplicate'), 'false') <> 'true'
  AND COALESCE(lower(i.data->>'isReversed'), 'false') <> 'true'
  AND upper(COALESCE(i.data->>'status', '')) NOT IN ('REVERSED', 'VOIDED')
  AND upper(COALESCE(i.data->>'scanStatus', '')) NOT IN ('REJECTED', 'DUPLICATE', 'DUPLICATE_BLOCKED')
  AND upper(COALESCE(i.data->>'syncStatus', '')) NOT IN ('FAILED', 'REJECTED', 'DUPLICATE', 'DUPLICATE_BLOCKED')
  AND COALESCE(i.data->>'masterFound', 'true') <> 'false'
  AND COALESCE(i.data->>'masterMatch', 'true') <> 'false'
  AND COALESCE(i.data->>'isMasterMatched', 'true') <> 'false'
  AND concat_ws(' ', i.data->>'warnings', i.data->>'remarks') !~* 'not found in master'
  AND concat_ws(' ', i.data->>'dealerName', i.data->>'deviceId', i.data->>'deviceName', i.data->>'rawUpi', i.data->>'rawScan', i.data->>'rawScanString', i.data->>'staffName', i.data->>'partName', i.data->>'partDescription') !~* '(sync test|test sync|sync-test|SYNCPT|scan test)'
`;

function scopedWhere(filter = {}, alias = 'i') {
  const clauses = [Prisma.sql`${Prisma.raw(`${alias}."dealerCode"`)} = ${String(filter.dealerCode || '')}`,
    Prisma.sql`${Prisma.raw(`${alias}."auditId"`)} = ${String(filter.auditId || '')}`];
  const timestamp = filter.timestamp || {};
  if (timestamp.$gte) clauses.push(Prisma.sql`${Prisma.raw(`${alias}."timestamp"`)} >= ${new Date(timestamp.$gte)}`);
  if (timestamp.$lt) clauses.push(Prisma.sql`${Prisma.raw(`${alias}."timestamp"`)} < ${new Date(timestamp.$lt)}`);
  return Prisma.join(clauses, ' AND ');
}

function inventoryCtes(filter = {}) {
  const where = scopedWhere(filter);
  return Prisma.sql`WITH filtered AS (
    SELECT i.id, i.data, i."timestamp", i."createdAt", i."normalizedPartNumber", i."partNumber", i."scanType", i."type", i."movementType", i."source", i."binLocation", i.bin,
      upper(COALESCE(NULLIF(i."normalizedPartNumber", ''), NULLIF(i."partNumber", ''), i.data->>'normalizedPartNumber', i.data->>'partNumber', i.data->>'part', '')) AS part,
      upper(COALESCE(NULLIF(i.data->>'stockDeductedFromBin', ''), NULLIF(i.data->>'sourceBin', ''), NULLIF(i.data->>'returnedToBin', ''), NULLIF(i."binLocation", ''), NULLIF(i.bin, ''), i.data->>'binLocation', i.data->>'bin', '')) AS bin_code,
      upper(COALESCE(NULLIF(i."scanType", ''), NULLIF(i."type", ''), NULLIF(i."movementType", ''), i.data->>'scanType', i.data->>'type', i.data->>'movementType', 'INWARD')) AS movement,
      upper(COALESCE(NULLIF(i.source, ''), i.data->>'scanSource', i.data->>'entryMode', i.data->>'source', '')) AS entry_source,
      COALESCE(i."timestamp", i."scanTime", i."createdAt") AS event_at,
      CASE WHEN COALESCE(i.data->>'qty', i.data->>'quantity', '1') ~ '^-?[0-9]+([.][0-9]+)?$' THEN abs((COALESCE(i.data->>'qty', i.data->>'quantity', '1'))::numeric) ELSE 1 END AS qty,
      COALESCE(NULLIF(i.data->>'rawUpiHash', ''), NULLIF(i.data->>'rawUpi', ''), NULLIF(i.data->>'rawScan', ''), NULLIF(i.data->>'rawScanString', ''), NULLIF(i.data->>'rawBarcode', ''), NULLIF(i.data->>'rawQR', ''), NULLIF(i."qrFingerprint", ''), NULLIF(i.data->>'qrFingerprint', ''), CASE WHEN COALESCE(i.data->>'syncKey', '') <> '' AND upper(COALESCE(i.source, i.data->>'source', '')) NOT LIKE '%MANUAL%' THEN concat('SYNC:', i.data->>'syncKey') ELSE concat('ROW:', i.id) END) AS identity_key
    FROM inventories i WHERE ${where} AND ${Prisma.raw(ACTIVE)}
  ), ranked AS (
    SELECT *, row_number() OVER (PARTITION BY part, movement, identity_key ORDER BY event_at ASC NULLS LAST, id ASC) AS duplicate_rank
    FROM filtered WHERE part <> ''
  ), scans AS (SELECT * FROM ranked WHERE duplicate_rank = 1)`;
}

async function scanPartBinSummary(filter = {}, client = getPrismaClient()) {
  const ctes = inventoryCtes(filter);
  const rows = await client.$queryRaw(Prisma.sql`${ctes}
    SELECT part AS "partNumber", bin_code AS "binLocation", movement,
      SUM(qty)::float8 AS "scanQuantity", COUNT(*)::int AS "scanRows",
      SUM(CASE WHEN movement IN ('INWARD','AUDIT','FITTED_RETURN') THEN qty WHEN movement IN ('OUTWARD','DAMAGE','FITTED') THEN -qty ELSE 0 END)::float8 AS "physicalQuantity",
      SUM(CASE WHEN movement = 'FITTED' AND upper(COALESCE(data->>'status', data->>'fittedStatus', 'FITTED_PENDING')) NOT IN ('BILLED','RETURNED_TO_BIN','CANCELLED') THEN qty ELSE 0 END)::float8 AS "workshopQuantity",
      COUNT(*) FILTER (WHERE event_at >= (date_trunc('day', timezone('Asia/Kolkata', now())) AT TIME ZONE 'Asia/Kolkata'))::int AS "todayRows",
      (array_agg(data ORDER BY event_at DESC NULLS LAST, id DESC))[1] AS "priceSnapshot",
      (array_agg(event_at ORDER BY event_at DESC NULLS LAST, id DESC))[1] AS "latestScanAt"
    FROM scans GROUP BY part, bin_code, movement`);
  return rows;
}

async function scanSourceCounts(filter = {}, client = getPrismaClient()) {
  const ctes = inventoryCtes(filter);
  const rows = await client.$queryRaw(Prisma.sql`${ctes}
    SELECT CASE
      WHEN entry_source ~* '(ocr|handwrit|ai)' THEN 'ocr'
      WHEN entry_source ~* '(excel|upload)' THEN 'excel'
      WHEN entry_source ~* 'manual' THEN 'manual'
      WHEN entry_source ~* '(barcode|qr|scan|camera|mobile)' THEN 'barcode'
      ELSE 'other' END AS source, COUNT(*)::int AS count, SUM(qty)::float8 AS quantity
    FROM scans GROUP BY 1`);
  const counts = { barcode: 0, manual: 0, excel: 0, ocr: 0, other: 0 };
  const quantities = { barcode: 0, manual: 0, excel: 0, ocr: 0, other: 0 };
  rows.forEach(row => { if (Object.hasOwn(counts, row.source)) { counts[row.source] = Number(row.count || 0); quantities[row.source] = Number(row.quantity || 0); } });
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  return { total, counts, quantities, percentages: Object.fromEntries(Object.entries(counts).map(([key, count]) => [key, total ? Math.round(count / total * 100) : 0])) };
}

async function dealerStockSummary(filter = {}, client = getPrismaClient()) {
  const rows = await client.$queryRaw(Prisma.sql`WITH stock_rows AS (
    SELECT upper(COALESCE(NULLIF("normalizedPartNumber", ''), NULLIF("partNumber", ''), data->>'partNo', data->>'part', '')) AS part,
      CASE WHEN COALESCE(data->>'dmsStock', data->>'systemQty', data->>'qty', data->>'quantity', '0') ~ '^-?[0-9]+([.][0-9]+)?$' THEN (COALESCE(data->>'dmsStock', data->>'systemQty', data->>'qty', data->>'quantity', '0'))::numeric ELSE 0 END AS quantity,
      data, "updatedAt", id
    FROM dealer_stock_master WHERE "dealerCode" = ${String(filter.dealerCode || '')} AND "auditId" = ${String(filter.auditId || '')}
  ) SELECT part AS "partNumber", SUM(quantity)::float8 AS quantity,
      (array_agg(data ORDER BY "updatedAt" DESC, id DESC))[1] AS snapshot, COUNT(*)::int AS "sourceRows"
    FROM stock_rows WHERE part <> '' GROUP BY part`);
  return rows.map(row => ({ ...row, partNumber: normalizePartNumber(row.partNumber), dmsStock: Number(row.quantity || 0) }));
}

function summarizeGroups(scanRows = [], stockRows = [], priceByPart = new Map(), filter = {}) {
  const physicalByPart = new Map();
  const binTotals = new Map();
  let totalQuantity = 0;
  let totalWorkshopQty = 0;
  let scanCount = 0;
  let todayCount = 0;
  const movementCounts = { inward: 0, outward: 0, fitted: 0, damage: 0 };
  let latestScan = null;
  scanRows.forEach(row => {
    const partNumber = normalizePartNumber(row.partNumber);
    const physical = physicalByPart.get(partNumber) || { quantity: 0, bins: new Set(), priceSnapshot: row.priceSnapshot || {} };
    const movement = String(row.movement || '').toUpperCase();
    const qty = Number(row.scanQuantity || 0);
    const signed = Number(row.physicalQuantity || 0);
    physical.quantity += signed;
    physical.bins.add(row.binLocation || '');
    totalQuantity += qty;
    totalWorkshopQty += Number(row.workshopQuantity || 0);
    scanCount += Number(row.scanRows || 0);
    todayCount += Number(row.todayRows || 0);
    if (movement === 'INWARD' || movement === 'AUDIT' || movement === 'FITTED_RETURN') movementCounts.inward += qty;
    if (movement === 'OUTWARD') movementCounts.outward += qty;
    if (movement === 'FITTED') movementCounts.fitted += qty;
    if (movement === 'DAMAGE') movementCounts.damage += qty;
    const bin = String(row.binLocation || '').trim();
    if (bin && signed !== 0) binTotals.set(bin, (binTotals.get(bin) || 0) + signed);
    if (row.latestScanAt && (!latestScan || new Date(row.latestScanAt) > new Date(latestScan.time))) latestScan = { time: row.latestScanAt, part: partNumber };
    if (row.latestScanAt && (!physical.latestAt || new Date(row.latestScanAt) > new Date(physical.latestAt))) {
      physical.latestAt = row.latestScanAt;
      physical.priceSnapshot = row.priceSnapshot || physical.priceSnapshot;
    }
    physicalByPart.set(partNumber, physical);
  });

  const stockByPart = new Map(stockRows.map(row => [normalizePartNumber(row.partNumber), row]));
  const parts = new Set([...physicalByPart.keys(), ...stockByPart.keys()]);
  const valuationRows = Array.from(parts, partNumber => {
    const physical = physicalByPart.get(partNumber) || { quantity: 0, priceSnapshot: {} };
    const stock = stockByPart.get(partNumber);
    const saved = stock?.snapshot || physical.priceSnapshot || {};
    const pricing = savedAuditPrice(saved, priceByPart.get(partNumber) || null) || {};
    return { partNumber, dealerCode: filter.dealerCode, auditId: filter.auditId,
      dmsStock: Number(stock?.dmsStock || 0), actualStock: Number(physical.quantity || 0),
      dlc: Number(pricing.dlc ?? pricing.dlp ?? 0), mrp: Number(pricing.mrp || 0),
      uploadedStockPresent: Boolean(stock) };
  });
  const valuation = summarizeAuditValuation(valuationRows, { stockUploadPresent: stockRows.length > 0 });
  const reconciliation = { matched: 0, shortage: 0, excess: 0, pending: 0 };
  const categoryQty = { matched: 0, shortage: 0, excess: 0, pending: 0 };
  valuationRows.forEach(row => {
    const system = Number(row.dmsStock || 0), actual = Number(row.actualStock || 0);
    let key = '';
    if (system > 0 && actual <= 0) key = 'pending';
    else if (actual > system) key = 'excess';
    else if (system > 0 && actual < system) key = 'shortage';
    else if (system > 0 && actual === system) key = 'matched';
    if (key) { reconciliation[key] += 1; categoryQty[key] += key === 'shortage' || key === 'pending' ? Math.max(system - actual, 0) : key === 'excess' ? Math.max(actual - system, 0) : actual; }
  });
  const physicalDlc = valuation.totalPhysicalDlcValue ?? valuation.totalPhysicalDlcValueKnownSubtotal ?? 0;
  const systemDlc = valuation.totalDmsDlcValue ?? valuation.totalDmsDlcValueKnownSubtotal ?? 0;
  const categoryValue = { matched: 0, shortage: 0, excess: 0, pending: 0 };
  valuationRows.forEach(row => {
    const system = Number(row.dmsStock || 0), actual = Number(row.actualStock || 0), rate = Number(row.dlc || 0);
    const key = system > 0 && actual <= 0 ? 'pending' : actual > system ? 'excess' : system > 0 && actual < system ? 'shortage' : system > 0 && actual === system ? 'matched' : '';
    if (key && rate > 0) categoryValue[key] += Math.round((key === 'shortage' || key === 'pending' ? Math.max(system - actual, 0) : key === 'excess' ? Math.max(actual - system, 0) : actual) * rate * 100) / 100;
  });
  const positiveBinTotal = Array.from(binTotals.values()).reduce((sum, qty) => sum + Math.max(qty, 0), 0);
  const topBins = Array.from(binTotals, ([binLocation, quantity]) => ({ binLocation, quantity: Number(quantity.toFixed(3)) }))
    .filter(row => row.quantity > 0).sort((a, b) => b.quantity - a.quantity || a.binLocation.localeCompare(b.binLocation, undefined, { numeric: true }))
    .slice(0, 5).map(row => ({ ...row, percentage: positiveBinTotal ? Number((row.quantity / positiveBinTotal * 100).toFixed(1)) : 0 }));
  const uniqueParts = physicalByPart.size;
  const totalMasterParts = Number(stockRows.length ? stockRows.length : 0);
  return {
    stats: {
      totalUniqueScannedParts: uniqueParts,
      totalScanRecords: scanCount,
      totalScannedQuantity: totalQuantity,
      physicalBinStockQty: valuation.totalPhysicalQty,
      fittedWorkshopQty: totalWorkshopQty,
      totalDealerStockQty: valuation.totalPhysicalQty,
      totalScannedToday: todayCount,
      totalInward: movementCounts.inward, totalOutward: movementCounts.outward,
      manualCount: 0, fittedCount: movementCounts.fitted, damageCount: movementCounts.damage,
      auditCount: scanCount, failedCount: 0, activeDevices: 0, offlineDevices: 0, activeUsers: 0,
      pendingSync: 0, duplicateCount: 0, mismatchCount: reconciliation.shortage + reconciliation.excess,
      multipleBinPartCount: Array.from(physicalByPart.values()).filter(item => Array.from(item.bins).filter(Boolean).length > 1).length,
      totalMasterParts: 0,
      auditCompletionPercent: totalMasterParts ? Number((Math.min(100, uniqueParts / totalMasterParts * 100)).toFixed(1)) : 0,
      totalScannedValue: Number(physicalDlc || 0), actualStockValueDLC: Number(physicalDlc || 0),
      systemStockValue: Number(systemDlc || 0), masterStockValue: Number(systemDlc || 0), totalSystemValue: Number(systemDlc || 0),
      uploadedPartLineCount: stockRows.length, dealerStockPartLines: stockRows.length,
      dealerStockDmsQty: valuation.totalSystemQty, dealerStockValue: Number(systemDlc || 0),
      dealerStockMissingPriceLines: valuation.dmsPriceMissingParts,
      physicalDlcIncomplete: valuation.totalPhysicalDlcValue == null,
      valuationSummary: valuation, valuationComplete: valuation.valuationComplete,
      actualStockValueMRP: valuation.totalPhysicalMrpValue ?? valuation.totalPhysicalMrpValueKnownSubtotal ?? 0,
      valuationBasis: 'DLC', lastScanTime: latestScan?.time || null, lastScannedPart: latestScan?.part || ''
    },
    reconciliation: { categories: true, ...reconciliation, quantities: categoryQty, values: categoryValue, totalParts: valuation.totalParts,
      totalDmsStockQty: valuation.totalSystemQty, totalPhysicalQty: valuation.totalPhysicalQty,
      systemStockDlcValue: systemDlc, physicalStockDlcValue: physicalDlc,
      shortageQty: valuation.totalShortQty, excessQty: valuation.totalExcessQty,
      valuationComplete: valuation.valuationComplete },
    topBins,
    partCount: parts.size
  };
}

async function buildDashboardSummary(filter = {}, client = getPrismaClient()) {
  const [scanRows, sources, stockRows, activeUserRows] = await Promise.all([
    scanPartBinSummary(filter, client), scanSourceCounts(filter, client), dealerStockSummary(filter, client),
    client.$queryRaw(Prisma.sql`SELECT COUNT(DISTINCT i."userId")::int AS count FROM inventories i WHERE ${scopedWhere(filter)} AND i."timestamp" >= now() - interval '30 seconds' AND ${Prisma.raw(ACTIVE)}`)
  ]);
  const parts = Array.from(new Set([...scanRows.map(row => normalizePartNumber(row.partNumber)), ...stockRows.map(row => row.partNumber)].filter(Boolean)));
  const priceByPart = parts.length ? await getPricesFromPartMaster(parts, filter.dealerCode) : new Map();
  const result = summarizeGroups(scanRows, stockRows, priceByPart, filter);
  const binRows = filter.dealerCode ? await client.$queryRaw(Prisma.sql`SELECT COUNT(*)::int AS count FROM bins WHERE "dealerCode" = ${String(filter.dealerCode)} AND COALESCE(lower(data->>'active'), lower(data->>'isActive'), 'true') <> 'false' AND COALESCE(lower(data->>'isArchived'), 'false') <> 'true'`) : [{ count: 0 }];
  const activeBins = Number(binRows[0]?.count || 0);
  result.stats.activeUsers = Number(activeUserRows[0]?.count || 0);
  return { ...result, sources, activeBinCount: activeBins, scanSourceCounts: sources.counts };
}

module.exports = { ACTIVE, scopedWhere, inventoryCtes, scanPartBinSummary, scanSourceCounts, dealerStockSummary, summarizeGroups, buildDashboardSummary };
