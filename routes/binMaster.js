const express = require('express');
const Bin = require('../models/Bin');
const auth = require('./auth');
const centralBins = require('../services/CentralBinService');

const router = express.Router();

function clean(value) {
  return String(value || '').trim();
}

function upper(value) {
  return clean(value).toUpperCase();
}

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isValidBinCode(value) {
  const binCode = upper(value);
  return binCode && !['NULL', 'UNDEFINED'].includes(binCode);
}

function publicBin(bin, availableQty = 0) {
  return {
    id: String(bin._id || ''),
    _id: String(bin._id || ''),
    binCode: upper(bin.binCode),
    binName: clean(bin.binName || bin.binCode),
    dealerCode: upper(bin.dealerCode),
    category: clean(bin.category),
    active: bin.active !== false,
    availableQty: Number(availableQty || 0),
    createdAt: bin.createdAt,
    updatedAt: bin.updatedAt
  };
}

function compactBins(rows = [], stockByBin = new Map()) {
  const seen = new Set();
  return rows
    .map((bin) => publicBin(bin, stockByBin.get(upper(bin.binCode)) || 0))
    .filter((bin) => {
      if (!isValidBinCode(bin.binCode)) return false;
      const key = `${bin.dealerCode}:${bin.binCode}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.binCode.localeCompare(b.binCode, undefined, { numeric: true, sensitivity: 'base' }));
}

function csvCell(value) {
  const text = String(value === undefined || value === null ? '' : value);
  return `"${text.replace(/"/g, '""')}"`;
}

async function loadBins({ dealerCode, q, includeHistory }) {
  // Bin Master shows the same live ledger as every operational picker.  Old
  // master rows are retained for audit history but are not presented as bins
  // that operators can use.  Administrators can request historical rows when
  // investigating a past transaction.
  return reqIncludeHistory({ includeHistory })
    ? centralBins.list(dealerCode, { q, includeInactive: true })
    : centralBins.activeLedger(dealerCode, { q });
}

function reqIncludeHistory(input = {}) {
  return String(input.includeHistory || '').toLowerCase() === 'true';
}

router.get('/', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = upper(req.query.dealerCode);
    if (!dealerCode) {
      return res.json({ success: true, bins: [], count: 0, message: 'Select dealer to view bins' });
    }
    const { bins } = await loadBins({ dealerCode, q: clean(req.query.q), includeHistory: req.query.includeHistory });
    return res.json({ success: true, dealerCode, bins, count: bins.length });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.get('/export', auth.requireAuth, async (req, res) => {
  try {
    const dealerCode = upper(req.query.dealerCode);
    if (!dealerCode) return res.status(400).json({ success: false, message: 'Dealer code is required' });
    const { bins } = await loadBins({ dealerCode, q: clean(req.query.q), includeHistory: req.query.includeHistory });
    const header = ['Dealer Code', 'Bin Code', 'Bin Name', 'Category', 'Status', 'Available Stock'];
    const rows = bins.map((bin) => [bin.dealerCode, bin.binCode, bin.binName, bin.category, bin.active ? 'ACTIVE' : 'INACTIVE', bin.availableQty]);
    const csv = [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="Bin_Master_${dealerCode}.csv"`);
    return res.send(csv);
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.post('/create', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const dealerCode = upper(req.body.dealerCode);
    const binCode = upper(req.body.binCode || req.body.bin || req.body.name);
    if (!dealerCode) return res.status(400).json({ success: false, message: 'Dealer code is required' });
    if (!isValidBinCode(binCode)) return res.status(400).json({ success: false, message: 'Bin code is required' });

    const { bin } = await centralBins.create(dealerCode, binCode, req.body);
    req.io.emit('master:update', { dealerCode, scope: 'bins' });
    return res.json({ success: true, bin: publicBin(bin), message: 'Bin saved' });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.post('/bulk-create', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const dealerCode = upper(req.body.dealerCode);
    const prefix = upper(req.body.prefix);
    const suffix = upper(req.body.suffix);
    const start = Number(req.body.startNumber ?? req.body.start);
    const end = Number(req.body.endNumber ?? req.body.end);
    const padding = Math.max(0, Math.min(Number(req.body.padding || 0), 8));
    const category = clean(req.body.category);

    if (!dealerCode) return res.status(400).json({ success: false, message: 'Dealer code is required' });
    if (!Number.isInteger(start) || !Number.isInteger(end)) {
      return res.status(400).json({ success: false, message: 'Start Number and End Number are required' });
    }
    if (start > end) return res.status(400).json({ success: false, message: 'Start Number must be less than or equal to End Number' });
    if (end - start + 1 > 5000) return res.status(400).json({ success: false, message: 'Bin sequence limit is 5000 bins at a time' });

    const requestedBins = [];
    for (let value = start; value <= end; value += 1) {
      const sequence = padding > 0 ? String(value).padStart(padding, '0') : String(value);
      const binCode = upper(`${prefix}${sequence}${suffix}`);
      if (isValidBinCode(binCode)) {
        requestedBins.push({ dealerCode, binCode, binName: binCode, category, active: true });
      }
    }
    const uniqueBins = Array.from(new Map(requestedBins.map((bin) => [bin.binCode, bin])).values());
    const existing = await Bin.find({ dealerCode, binCode: { $in: uniqueBins.map((bin) => bin.binCode) } }).select('binCode').lean();
    const existingSet = new Set(existing.map((bin) => upper(bin.binCode)));
    const newBins = uniqueBins.filter((bin) => !existingSet.has(bin.binCode));

    await require('../services/prisma').withDatabaseTransaction(async () => {
      for (const bin of newBins) await centralBins.create(dealerCode, bin.binCode, bin);
    });

    req.io.emit('master:update', { dealerCode, scope: 'bins' });
    return res.json({
      success: true,
      dealerCode,
      createdCount: newBins.length,
      skippedDuplicateCount: uniqueBins.length - newBins.length,
      duplicateCount: uniqueBins.length - newBins.length,
      bins: newBins,
      duplicates: uniqueBins.filter((bin) => existingSet.has(bin.binCode)).map((bin) => bin.binCode)
    });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.put('/:id', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Invalid bin id' });
    const dealerCode = upper(req.activeDealerId || req.body.dealerCode);
    const updated = await centralBins.update(id, dealerCode, req.body);
    req.io.emit('master:update', { dealerCode, scope: 'bins' });
    return res.json({ success: true, bin: publicBin(updated), message: 'Bin updated' });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.delete('/:id', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Invalid bin id' });
    const bin = await Bin.findOne({ _id: id, dealerCode: req.activeDealerId }).lean();
    if (!bin) return res.status(404).json({ success: false, message: 'Bin not found' });
    const deleted = await centralBins.removeMatching({ _id: id, dealerCode: req.activeDealerId });
    if (!deleted.deletedCount) return res.status(404).json({ success: false, message: 'Bin not found' });
    req.io.emit('master:update', { dealerCode: upper(bin.dealerCode), scope: 'bins' });
    return res.json({ success: true, ...deleted, bin: publicBin(bin), message: deleted.archivedCount ? 'Bin archived; historical records retained' : 'Empty bin deleted' });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

module.exports = router;
