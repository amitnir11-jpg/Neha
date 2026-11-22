const Setting = require('../models/Setting');
const { withDatabaseTransaction } = require('./prisma');
const defaults = { labelWidthMm: 70, labelHeightMm: 28, qrSizeMm: 20, partFontSize: 12, binFontSize: 18, boldText: true, printArea: 'full', copies: 1 };
function normalizePreferences(input = {}) {
  const settings = {};
  for (const [name, min, max] of [['labelWidthMm',20,210],['labelHeightMm',12,140],['qrSizeMm',8,90],['partFontSize',6,32],['binFontSize',6,24],['copies',1,100]]) {
    const value = Number(input.settings?.[name]);
    settings[name] = Number.isFinite(value) && value >= min && value <= max ? value : defaults[name];
  }
  settings.copies = Math.floor(settings.copies);
  settings.boldText = input.settings?.boldText !== false;
  settings.printArea = input.settings?.printArea === 'custom' ? 'custom' : 'full';
  const list = (values, limit) => [...new Set((Array.isArray(values) ? values : []).filter(x => typeof x === 'string').map(x => x.trim().toUpperCase()).filter(x => x && x.length <= limit && !/[\r\n\t]/.test(x)))].slice(0,1000);
  return { settings, selectedBins: list(input.selectedBins,100), selectedPartKeys: list(input.selectedPartKeys,200), partSearch: String(input.partSearch || '').slice(0,100) };
}
function keyFor(userId, dealerCode) {
  if (!userId || !dealerCode || dealerCode === 'ALL') throw Object.assign(new Error('Select a dealer to save label settings.'), { status: 400 });
  return `bin-label-preferences:${userId}:${dealerCode}`;
}
async function read(userId, dealerCode) {
  const row = await Setting.findOne({ key: keyFor(userId, dealerCode) }).lean();
  return row ? normalizePreferences(row.preferences) : null;
}
async function save(userId, dealerCode, input) {
  const key = keyFor(userId, dealerCode);
  const writer = String(input.writer || '');
  const sequence = Number(input.sequence);
  if (!/^[a-z0-9-]{8,80}$/i.test(writer) || !Number.isSafeInteger(sequence) || sequence < 1) throw Object.assign(new Error('Invalid preference save revision.'), { status: 400 });
  const preferences = normalizePreferences(input);
  return withDatabaseTransaction(async db => {
    await db.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', key);
    const current = await Setting.findOne({ key }).lean();
    const revisions = { ...(current?.writerRevisions || {}) };
    if (Number(revisions[writer] || 0) >= sequence) return { saved: false };
    revisions[writer] = sequence;
    // Bound metadata while retaining recent browser sessions.
    const writerRevisions = Object.fromEntries(Object.entries(revisions).slice(-32));
    await Setting.findOneAndUpdate({ key }, { $set: { key, userId, dealerCode, preferences, writerRevisions } }, { upsert: true, new: true });
    return { saved: true };
  });
}
module.exports = { read, save, normalizePreferences };
