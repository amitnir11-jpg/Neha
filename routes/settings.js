const express = require('express');
const Setting = require('../models/Setting');
const auth = require('./auth');
const authSessions = require('../services/AuthSessionService');

const router = express.Router();
const SMART_BIN_KEY = 'smart-bin-suggestion';
const DEFAULT_SETTINGS = {
  enabled: true,
  allowMultipleLocations: true,
  requireReason: true,
  maxAllowedLocationsPerPart: 3
};
let smartBinSettingsCache = null;
let smartBinSettingsRead = null;

function clean(value) {
  return String(value === undefined || value === null ? '' : value).trim();
}

function toBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') return Boolean(fallback);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const text = clean(value).toLowerCase();
  if (['true', '1', 'yes', 'y', 'on'].includes(text)) return true;
  if (['false', '0', 'no', 'n', 'off'].includes(text)) return false;
  return Boolean(fallback);
}

function toInteger(value, fallback) {
  const parsed = Number.parseInt(String(value === undefined || value === null || value === '' ? fallback : value), 10);
  return Number.isFinite(parsed) ? parsed : Number.parseInt(String(fallback), 10);
}

function normalizeSettings(input = {}) {
  const source = input && typeof input === 'object'
    ? (input.data && typeof input.data === 'object' ? { ...input.data, ...input } : { ...input })
    : {};
  return {
    enabled: toBoolean(source.enabled, DEFAULT_SETTINGS.enabled),
    allowMultipleLocations: toBoolean(source.allowMultipleLocations, DEFAULT_SETTINGS.allowMultipleLocations),
    requireReason: toBoolean(source.requireReason, DEFAULT_SETTINGS.requireReason),
    maxAllowedLocationsPerPart: Math.max(1, toInteger(source.maxAllowedLocationsPerPart, DEFAULT_SETTINGS.maxAllowedLocationsPerPart) || DEFAULT_SETTINGS.maxAllowedLocationsPerPart)
  };
}

async function readSettings() {
  if (smartBinSettingsCache) return { ...smartBinSettingsCache };
  if (smartBinSettingsRead) return { ...(await smartBinSettingsRead) };
  smartBinSettingsRead = (async () => {
    let record;
    try {
      record = await Setting.findOne({ key: SMART_BIN_KEY }).lean();
    } catch (_) {
      return { ...DEFAULT_SETTINGS };
    }
    smartBinSettingsCache = record
      ? { ...DEFAULT_SETTINGS, ...normalizeSettings(record) }
      : { ...DEFAULT_SETTINGS };
    return smartBinSettingsCache;
  })();
  try {
    return { ...(await smartBinSettingsRead) };
  } finally {
    smartBinSettingsRead = null;
  }
}

router.get('/smart-bin-suggestion', auth.requireAuth, async (req, res) => {
  try {
    const settings = await readSettings();
    return res.json({
      success: true,
      key: SMART_BIN_KEY,
      ...settings
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to load smart bin suggestion settings',
      key: SMART_BIN_KEY,
      ...DEFAULT_SETTINGS
    });
  }
});

router.post('/smart-bin-suggestion', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const payload = normalizeSettings(req.body || {});
    const updated = await Setting.findOneAndUpdate(
      { key: SMART_BIN_KEY },
      {
      $set: {
          key: SMART_BIN_KEY,
          enabled: payload.enabled,
          allowMultipleLocations: payload.allowMultipleLocations,
          requireReason: payload.requireReason,
          maxAllowedLocationsPerPart: payload.maxAllowedLocationsPerPart,
          updatedBy: clean(req.user && (req.user.username || req.user.email || req.user.name || req.user.id)),
          updatedByName: clean(req.user && (req.user.name || req.user.username || req.user.email))
        }
      },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    ).lean();

    const settings = normalizeSettings(updated || payload);
    smartBinSettingsCache = { ...settings };
    return res.json({
      success: true,
      key: SMART_BIN_KEY,
      ...settings,
      updatedBy: clean(req.user && (req.user.username || req.user.email || req.user.name || req.user.id)),
      updatedByName: clean(req.user && (req.user.name || req.user.username || req.user.email))
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to save smart bin suggestion settings'
    });
  }
});

router.get('/auth-session', auth.requireAuth, auth.requireSuperAdmin, async (_req, res) => {
  try {
    return res.json({ success: true, ...(await authSessions.getSettings({ force: true })) });
  } catch (error) {
    return res.status(503).json({ success: false, message: error.message || 'Failed to load session settings' });
  }
});

router.post('/auth-session', auth.requireAuth, auth.requireSuperAdmin, async (req, res) => {
  try {
    const updatedBy = req.user.username || req.user.email || req.user.name || req.user.id;
    const settings = await authSessions.saveSettings(req.body || {}, updatedBy);
    return res.json({ success: true, ...settings });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || 'Failed to save session settings' });
  }
});

module.exports = router;
module.exports.readSettings = readSettings;
module.exports.normalizeSettings = normalizeSettings;
module.exports.DEFAULT_SETTINGS = DEFAULT_SETTINGS;
