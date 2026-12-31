const Bin = require('../models/Bin');
const ScanAuditLog = require('../models/ScanAuditLog');
const { Prisma, getPrismaClient, withDatabaseTransaction, afterDatabaseCommit } = require('./prisma');
const { invalidateCache } = require('../utils/safeCache');
const events = new (require('events').EventEmitter)();
const categoryCache = new Map();
const normalize = value => String(value ?? '').trim().toUpperCase();
const STOCK_MESSAGE = 'Cannot delete this bin location. Inventory is currently available in this bin. Please transfer or remove all stock from this bin before deleting it.';
function fail(message, code = 'BIN_IN_USE', status = 409) { return Object.assign(new Error(message), { status, code }); }
function valid(code) { return code && code.length <= 100 && !/[\r\n\t]/.test(code) && !['NULL','UNDEFINED','N/A','-'].includes(code); }
function changed(dealerCode) {
  categoryCache.delete(normalize(dealerCode));
  afterDatabaseCommit(() => {
    invalidateCache({ tags: ['bins','master','inventory','reports','dashboard','search'], scope: { dealerCode } });
    events.emit('changed', { dealerCode, scope: 'bins' });
  });
}
async function lockDealer(db, dealerCode) {
  if (!dealerCode || dealerCode === 'ALL') throw fail('Select one dealer.', 'DEALER_REQUIRED', 400);
  await db.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `central-bins:${dealerCode}`);
}
async function lockBinIdentity(db, dealerCode, binCode) {
  if (!dealerCode || dealerCode === 'ALL') throw fail('Select one dealer.', 'DEALER_REQUIRED', 400);
  await db.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', `central-bin:${dealerCode}:${binCode}`);
}
async function stock(dealerCode) { return require('./QrAvailableStockService').getAvailableQrStock(dealerCode); }
async function recoverStockBins(dealerCode) {
  const dealer = normalize(dealerCode);
  return withDatabaseTransaction(async db => {
    await lockDealer(db, dealer);
    const snapshot = await stock(dealer);
    const restored = [];
    for (const [binCode, qty] of snapshot.bins) {
      if (!(qty > 0) || !valid(binCode)) continue;
      const existing = await Bin.findOne({ dealerCode: dealer, binCode }).lean();
      if (existing && existing.active !== false && !existing.isArchived) continue;
      const bin = existing
        ? await Bin.findOneAndUpdate({ _id: existing._id }, { $set: { active: true, isArchived: false, archivedAt: null, restoredAt: new Date(), restoreReason: 'Existing ledger stock requires this bin.' } }, { new: true }).lean()
        : await Bin.create({ dealerCode: dealer, binCode, binName: binCode, active: true, creationSource: 'STOCK_RECOVERY' });
      restored.push(binCode);
      await ScanAuditLog.create({ action: 'RESTORE_STOCKED_BIN', dealerCode: dealer, binLocation: binCode,
        reason: 'Restored missing/inactive Bin Master identity for existing available inventory.',
        oldData: existing || null, newData: { binId: String(bin._id), binCode, availableQty: qty } });
    }
    if (restored.length) changed(dealer);
    return { snapshot, restored };
  });
}
function visibleInBinManagement(row, options = {}) {
  return valid(normalize(row?.binCode))
    && !row?.isArchived
    && (options.includeInactive || row?.active !== false);
}
async function list(dealerCode, options = {}) {
  const dealer = normalize(dealerCode);
  if (!dealer || dealer === 'ALL') return { bins: [], stockByBin: new Map(), restored: [] };
  const { snapshot, restored } = await recoverStockBins(dealer);
  const rows = await Bin.find({ dealerCode: dealer }).lean();
  const q = String(options.q || '').trim().toUpperCase();
  // Inactive bins remain visible to administrators so they can activate or
  // delete them. Archived bins are different: they were removed from Bin
  // Management but their historical scan references must be retained.
  const bins = rows.filter(row => visibleInBinManagement(row, options)
    && (!options.stockOnly || Number(snapshot.bins.get(normalize(row.binCode)) || 0) > 0)
    && (!q || [row.binCode,row.binName,row.category].some(value => normalize(value).includes(q))))
    .map(row => ({ ...row, id: String(row._id), binCode: normalize(row.binCode), binLocation: normalize(row.binCode),
      active: row.active !== false && !row.isArchived, availableQty: Number(snapshot.bins.get(normalize(row.binCode)) || 0) }))
    .sort((a,b) => a.binCode.localeCompare(b.binCode, undefined, { numeric: true, sensitivity: 'base' }));
  return { bins, stockByBin: snapshot.bins, snapshot, restored };
}
async function listPage(dealerCode, options = {}) {
  const dealer = normalize(dealerCode);
  if (!dealer || dealer === 'ALL') return { bins: [], total: 0, page: 1, limit: 25, categories: [] };
  const page = Math.max(1, Math.floor(Number(options.page) || 1));
  const limit = Math.max(1, Math.min(100, Math.floor(Number(options.limit) || 25)));
  const filter = { dealerCode: dealer, isArchived: { $ne: true } };
  const query = String(options.q || '').trim();
  if (query) {
    const safe = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.$or = ['binCode', 'binName', 'category'].map(field => ({ [field]: { $regex: safe, $options: 'i' } }));
  }
  if (options.status === 'active') filter.active = { $ne: false };
  else if (options.status === 'inactive') filter.active = false;
  if (String(options.category || '').trim()) filter.category = String(options.category).trim();

  const now = Date.now();
  const cachedCategories = categoryCache.get(dealer);
  const categoriesPromise = cachedCategories && now - cachedCategories.at < 30000
    ? Promise.resolve(cachedCategories.values)
    : getPrismaClient().$queryRaw(Prisma.sql`
        SELECT DISTINCT NULLIF(BTRIM("data"->>'category'), '') AS category
        FROM "bins"
        WHERE "dealerCode" = ${dealer} AND COALESCE("data"->>'isArchived', 'false') <> 'true'
          AND NULLIF(BTRIM("data"->>'category'), '') IS NOT NULL
        ORDER BY category
      `).then(rows => {
        const values = rows.map(row => String(row.category || '').trim()).filter(Boolean);
        categoryCache.set(dealer, { at: Date.now(), values });
        return values;
      });
  const [total, rows, snapshot, categories] = await Promise.all([
    Bin.countDocuments(filter),
    Bin.find(filter).sort({ binCode: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    stock(dealer),
    categoriesPromise
  ]);
  const bins = rows.map(row => ({ ...row, id: String(row._id), binCode: normalize(row.binCode),
    binLocation: normalize(row.binCode), dealerCode: dealer,
    active: row.active !== false && !row.isArchived,
    availableQty: Number(snapshot.bins.get(normalize(row.binCode)) || 0) }));
  return { bins, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)), categories };
}
// The application-wide active-bin ledger.  Do not use the Bin Master as a
// dropdown source: it may contain historical/configuration rows with no stock.
// This view is intentionally derived only from positive available inventory.
async function activeLedger(dealerCode, options = {}) {
  const dealer = normalize(dealerCode);
  if (!dealer || dealer === 'ALL') return { bins: [], stockByBin: new Map(), restored: [] };
  const snapshot = await stock(dealer);
  const q = String(options.q || '').trim().toUpperCase();
  let masterRows = await Bin.find({ dealerCode: dealer }).lean();
  const known = new Map(masterRows.map(row => [normalize(row.binCode), row]));
  if (Array.from(snapshot.bins.entries()).some(([code, qty]) => Number(qty) > 0
    && (!known.has(normalize(code)) || known.get(normalize(code)).active === false || known.get(normalize(code)).isArchived))) {
    await recoverStockBins(dealer);
    masterRows = await Bin.find({ dealerCode: dealer }).lean();
  }
  const masterByCode = new Map(masterRows.map(row => [normalize(row.binCode), row]));
  const bins = Array.from(snapshot.bins.entries())
    .filter(([binCode, qty]) => valid(normalize(binCode)) && Number(qty) > 0)
    .map(([binCode, qty]) => ({
      // A ledger identity intentionally does not depend on an old Bin Master
      // row.  This prevents a stale master row from becoming operational and
      // still exposes real stock if an older installation lost its identity.
      ...(masterByCode.get(normalize(binCode)) || {}),
      id: masterByCode.get(normalize(binCode))?._id ? String(masterByCode.get(normalize(binCode))._id) : '',
      binCode: normalize(binCode), binLocation: normalize(binCode),
      binName: masterByCode.get(normalize(binCode))?.binName || normalize(binCode), dealerCode: dealer,
      category: masterByCode.get(normalize(binCode))?.category || '',
      active: true, availableQty: Number(qty), creationSource: 'STOCK_LEDGER'
    }))
    .filter(bin => !q || [bin.binCode, bin.binName, bin.category].some(value => normalize(value).includes(q)))
    .sort((a,b) => a.binCode.localeCompare(b.binCode, undefined, { numeric: true, sensitivity: 'base' }));
  return { bins, stockByBin: snapshot.bins, snapshot, restored: [] };
}
async function create(dealerCode, binCode, input = {}) {
  const dealer = normalize(dealerCode), code = normalize(binCode);
  if (!valid(code)) throw fail('Enter a valid bin code.', 'INVALID_BIN', 400);
  return withDatabaseTransaction(async db => {
    // Serialize only creation/reactivation attempts for the same bin identity.
    // Distinct bins under the same dealer can be created concurrently.
    await lockBinIdentity(db, dealer, code);
    const existing = await Bin.findOne({ dealerCode: dealer, binCode: code }).lean();
    if (existing) {
      if (existing.active === false || existing.isArchived) {
        if (input.reactivateEmpty !== true) throw fail(`Bin ${code} is inactive. Reactivate it explicitly in Bin Master.`, 'BIN_INACTIVE');
        const bin = await Bin.findOneAndUpdate({ _id: existing._id, dealerCode: dealer }, { $set: {
          active: true, isArchived: false, archivedAt: null, restoredAt: new Date(),
          restoreReason: 'Explicitly selected as a new transfer destination.',
          creationSource: 'EXPLICIT_TRANSFER_DESTINATION'
        } }, { new: true }).lean();
        await ScanAuditLog.create({ action: 'RESTORE_TRANSFER_DESTINATION_BIN', dealerCode: dealer,
          binLocation: code, oldData: existing, newData: bin,
          reason: 'Operator explicitly created this empty transfer destination; history retained.' });
        changed(dealer);
        return { bin, created: false, reactivated: true };
      }
      if (input.creationSource === 'EXPLICIT_TRANSFER_DESTINATION' && existing.creationSource !== input.creationSource) {
        const bin = await Bin.findOneAndUpdate({ _id: existing._id, dealerCode: dealer },
          { $set: { creationSource: input.creationSource } }, { new: true }).lean();
        changed(dealer);
        return { bin, created: false, reactivated: false };
      }
      return { bin: existing, created: false };
    }
    const bin = await Bin.create({ dealerCode: dealer, binCode: code, binName: String(input.binName || code).trim(),
      category: String(input.category || '').trim(), active: true, creationSource: input.creationSource || 'EXPLICIT_USER_ACTION' });
    changed(dealer);
    return { bin, created: true };
  });
}
// Reopening an empty location for an INWARD scan is deliberate operator
// input, not an inventory-side effect. Keep the historical Bin Master row
// and make it available again for every client using the shared API.
async function restoreForInwardScan(dealerCode, binCode) {
  const dealer = normalize(dealerCode), code = normalize(binCode);
  if (!valid(code)) throw fail('Enter a valid bin code.', 'INVALID_BIN', 400);
  return withDatabaseTransaction(async db => {
    await lockDealer(db, dealer);
    const existing = await Bin.findOne({ dealerCode: dealer, binCode: code }).lean();
    if (!existing) throw fail(`Bin ${code} does not exist for dealer ${dealer}.`, 'BIN_NOT_FOUND', 404);
    if (existing.active !== false && !existing.isArchived) return { bin: existing, reactivated: false };
    const bin = await Bin.findOneAndUpdate({ _id: existing._id, dealerCode: dealer }, { $set: {
      active: true,
      isArchived: false,
      archivedAt: null,
      restoredAt: new Date(),
      restoreReason: 'Selected as the source bin for a new inward scan.'
    } }, { new: true }).lean();
    await ScanAuditLog.create({
      action: 'RESTORE_EMPTY_BIN_FOR_INWARD_SCAN',
      dealerCode: dealer,
      binLocation: code,
      oldData: existing,
      newData: { binId: String(bin._id), binCode: code, active: true, archived: false },
      reason: 'An operator selected this previously empty bin for a new inward scan.'
    });
    changed(dealer);
    return { bin, reactivated: true };
  });
}
async function assertSafe(db, bin) {
  await db.$queryRawUnsafe('SELECT id FROM bins WHERE id=$1 FOR UPDATE', String(bin._id));
  const [result] = await db.$queryRawUnsafe('SELECT daksh_bin_has_live_stock($1,$2) AS stock, daksh_bin_has_pending_refs($1,$2) AS pending', normalize(bin.dealerCode), normalize(bin.binCode));
  if (result.stock) throw fail(STOCK_MESSAGE, 'BIN_HAS_STOCK');
  if (result.pending) throw fail('Cannot delete or deactivate this bin. Pending transactions or stock allocations still reference it.', 'BIN_HAS_ACTIVE_REFERENCES');
}
async function removeMatching(filter, options = {}) {
  return withDatabaseTransaction(async db => {
    const rows = options.one ? [await Bin.findOne(filter).lean()].filter(Boolean) : await Bin.find(filter).lean();
    const dealers = [...new Set(rows.map(row => normalize(row.dealerCode)))].sort();
    for (const dealer of dealers) await lockDealer(db, dealer);
    // Validate the complete batch before archiving or deleting even one row.
    for (const bin of rows) await assertSafe(db, bin);
    let archivedCount = 0, physicalDeletedCount = 0;
    for (const bin of rows) {
      const [ref] = await db.$queryRawUnsafe('SELECT daksh_bin_has_history($1,$2) AS history', normalize(bin.dealerCode), normalize(bin.binCode));
      if (ref.history) {
        await Bin.updateOne({ _id: bin._id }, { $set: { active: false, isArchived: true, archivedAt: new Date(), archiveReason: 'User removed empty bin; historical references retained.' } });
        archivedCount++;
      } else {
        await db.bin.delete({ where: { id: String(bin._id) } });
        physicalDeletedCount++;
      }
      await ScanAuditLog.create({ action: ref.history ? 'ARCHIVE_BIN' : 'DELETE_EMPTY_BIN', dealerCode: bin.dealerCode,
        binLocation: bin.binCode, oldData: bin, newData: { active: false, archived: ref.history }, reason: 'Validated bin removal; no stock or pending allocation.' });
    }
    for (const dealer of dealers) changed(dealer);
    return { deletedCount: rows.length, archivedCount, physicalDeletedCount };
  });
}
async function update(id, dealerCode, input = {}) {
  return withDatabaseTransaction(async db => {
    const dealer = normalize(dealerCode);
    await lockDealer(db, dealer);
    const bin = await Bin.findOne({ _id: id, dealerCode: dealer }).lean();
    if (!bin) throw fail('Bin not found.', 'BIN_NOT_FOUND', 404);
    const code = normalize(input.binCode || bin.binCode);
    if (!valid(code)) throw fail('Enter a valid bin code.', 'INVALID_BIN', 400);
    if (input.dealerCode && normalize(input.dealerCode) !== dealer) throw fail('A bin cannot be moved to another dealer.', 'BIN_DEALER_MISMATCH');
    if (code !== normalize(bin.binCode)) {
      // A BIN with historical scans cannot have its identity rewritten. If it
      // is empty and has no pending references, retain that identity as an
      // archived historical row and create a fresh active row for the
      // corrected location. This lets administrators fix typos without
      // rewriting audit history or moving inventory implicitly.
      await assertSafe(db, bin);
      const [ref] = await db.$queryRawUnsafe('SELECT daksh_bin_has_history($1,$2) AS history', dealer, bin.binCode);
      await lockBinIdentity(db, dealer, code);
      const duplicate = await Bin.findOne({ dealerCode: dealer, binCode: code, _id: { $ne: id } }).lean();
      if (duplicate) throw fail(`Bin ${code} already exists for dealer ${dealer}.`, 'BIN_EXISTS');
      if (ref.history) {
        await Bin.updateOne({ _id: id, dealerCode: dealer }, { $set: {
          active: false, isArchived: true, archivedAt: new Date(),
          archiveReason: `Location corrected to ${code}; historical references retained.`
        } });
        const replacement = await Bin.create({ dealerCode: dealer, binCode: code,
          binName: String(input.binName || code).trim(), category: input.category === undefined ? bin.category : String(input.category),
          active: input.active !== false, creationSource: 'BIN_LOCATION_CORRECTION' });
        await ScanAuditLog.create({ action: 'CORRECT_BIN_LOCATION', dealerCode: dealer,
          binLocation: code, oldData: bin, newData: { binId: String(replacement._id), binCode: code },
          reason: `Empty bin location corrected from ${normalize(bin.binCode)} to ${code}; historical references remain attached to the archived original.` });
        changed(dealer);
        return replacement;
      }
    }
    if (input.active === false) await assertSafe(db, bin);
    const updated = await Bin.findOneAndUpdate({ _id: id, dealerCode: dealer }, { $set: {
      binCode: code, binName: String(input.binName || bin.binName || code).trim(), category: input.category === undefined ? bin.category : String(input.category),
      active: input.active === undefined ? bin.active !== false : input.active !== false,
      ...(input.active === true ? { isArchived: false, archivedAt: null } : {})
    } }, { new: true }).lean();
    changed(dealer); return updated;
  });
}
module.exports = { list, listPage, activeLedger, create, update, removeMatching, recoverStockBins, restoreForInwardScan, assertSafe, normalize, visibleInBinManagement, changed, events, STOCK_MESSAGE };

