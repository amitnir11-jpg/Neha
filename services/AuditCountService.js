const { stockMovementBin, stockMovementType, stockUnitQuantity, activeStockTransaction } = require('../utils/stockQuantity');

const COUNT_EVENT_TYPES = new Set(['UNIT_CAPTURE', 'MANUAL_SNAPSHOT', 'CORRECTION']);
const PRICE_POLICY = 'DLC captured on the first verified count for this part and audit; later master-price changes do not alter audit valuation.';

function clean(value) {
  return String(value ?? '').trim();
}

function eventValue(event = {}, key) {
  return event[key] ?? event.data?.[key] ?? event.newData?.[key];
}

function eventType(event = {}) {
  return clean(event.eventType || event.type || event.action).toUpperCase().replace(/^AUDIT_COUNT_/, '');
}

function timestampValue(event = {}) {
  const value = event.timestamp || event.scanTime || event.createdAt;
  const time = value ? new Date(value).getTime() : 0;
  return Number.isFinite(time) ? time : 0;
}

function numberValue(value, fallback = 0) {
  const parsed = Number(String(value ?? fallback).replace(/,/g, '').trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

function eventMatchesScope(event, scope = {}) {
  return (!scope.dealerCode || clean(event.dealerCode).toUpperCase() === clean(scope.dealerCode).toUpperCase())
    && (!scope.auditId || clean(event.auditId) === clean(scope.auditId))
    && (!scope.partNumber || clean(event.partNumber).toUpperCase() === clean(scope.partNumber).toUpperCase());
}

function countStateForBin(events = []) {
  const rows = events.slice().sort((a, b) => timestampValue(a) - timestampValue(b) || clean(a.id).localeCompare(clean(b.id)));
  const uniqueItems = new Set();
  let countMode = '';
  let quantity = 0;
  let countedAt = 0;
  let dlcSnapshot;

  rows.forEach((event) => {
    const type = eventType(event);
    if (!COUNT_EVENT_TYPES.has(type)) return;
    const mode = clean(eventValue(event, 'countMode')).toUpperCase();
    const time = timestampValue(event);
    const eventDlc = numberValue(eventValue(event, 'dlcSnapshot'), NaN);
    if (dlcSnapshot === undefined && Number.isFinite(eventDlc) && eventDlc >= 0) dlcSnapshot = eventDlc;

    if (type === 'UNIT_CAPTURE') {
      const itemKey = clean(eventValue(event, 'uniqueItemKey'));
      if (!itemKey || (countMode && countMode !== 'UNIT')) return;
      countMode = 'UNIT';
      if (uniqueItems.has(itemKey)) return;
      uniqueItems.add(itemKey);
      quantity += 1;
      countedAt = Math.max(countedAt, time);
      return;
    }

    if (type === 'MANUAL_SNAPSHOT' || type === 'CORRECTION') {
      if (mode && mode !== 'MANUAL') return;
      countMode = 'MANUAL';
      quantity = Math.max(0, numberValue(eventValue(event, 'quantity'), 0));
      countedAt = time;
    }
  });

  return {
    countMode,
    countedQty: quantity,
    countedAt: countedAt ? new Date(countedAt) : null,
    dlcSnapshot: Number.isFinite(dlcSnapshot) ? dlcSnapshot : 0
  };
}

function summarizeAuditCounts(events = [], scope = {}) {
  const binsByScope = new Map();
  (Array.isArray(events) ? events : []).filter((event) => eventMatchesScope(event, scope))
    .sort((a, b) => timestampValue(a) - timestampValue(b)).forEach((event) => {
    const type = eventType(event);
    if (!COUNT_EVENT_TYPES.has(type)) return;
    const partNumber = clean(event.partNumber).toUpperCase();
    const binLocation = clean(event.binLocation).toUpperCase();
    if (!partNumber || !binLocation) return;
    const key = [clean(event.dealerCode).toUpperCase(), clean(event.auditId), partNumber, binLocation].join('::');
    if (!binsByScope.has(key)) binsByScope.set(key, { partNumber, dealerCode: clean(event.dealerCode).toUpperCase(), auditId: clean(event.auditId), binLocation, events: [] });
    binsByScope.get(key).events.push(event);
  });

  const byPart = new Map();
  binsByScope.forEach((bin) => {
    const state = countStateForBin(bin.events);
    const part = byPart.get(bin.partNumber) || {
      partNumber: bin.partNumber,
      dealerCode: bin.dealerCode,
      auditId: bin.auditId,
      auditCountedQty: 0,
      auditCountStatus: 'COUNTED',
      dlcSnapshot: state.dlcSnapshot,
      countedAt: null,
      bins: []
    };
    const firstCount = bin.events.slice().sort((a, b) => timestampValue(a) - timestampValue(b))[0];
    if (firstCount) {
      const lockedDlc = numberValue(eventValue(firstCount, 'dlcSnapshot'), 0);
      if (!part.bins.length) part.dlcSnapshot = lockedDlc;
    }
    part.auditCountedQty += state.countedQty;
    if (state.countedAt && (!part.countedAt || state.countedAt > part.countedAt)) part.countedAt = state.countedAt;
    part.bins.push({ binLocation: bin.binLocation, ...state });
    byPart.set(bin.partNumber, part);
  });

  byPart.forEach((part) => {
    part.auditCountedQty = Math.round(part.auditCountedQty * 10000) / 10000;
    part.auditCountStatus = 'COUNTED';
    part.bins.sort((a, b) => a.binLocation.localeCompare(b.binLocation));
  });
  return byPart;
}

function movementAfterCount(count, movements = []) {
  const totals = { outwardAfterCountQty: 0, fittedAfterCountQty: 0 };
  if (!count || !Array.isArray(count.bins)) return totals;
  const byBin = new Map(count.bins.map((bin) => [clean(bin.binLocation).toUpperCase(), bin.countedAt ? new Date(bin.countedAt).getTime() : 0]));
  (Array.isArray(movements) ? movements : []).forEach((movement) => {
    if (!activeStockTransaction(movement)) return;
    if (movement.dealerCode && count.dealerCode && clean(movement.dealerCode).toUpperCase() !== clean(count.dealerCode).toUpperCase()) return;
    if (movement.auditId && count.auditId && clean(movement.auditId) !== clean(count.auditId)) return;
    if (movement.partNumber && count.partNumber && clean(movement.partNumber).toUpperCase() !== clean(count.partNumber).toUpperCase()) return;
    const type = stockMovementType(movement);
    if (!['OUTWARD', 'FITTED'].includes(type)) return;
    const bin = stockMovementBin(movement);
    const countedAt = byBin.get(bin);
    if (!countedAt) return;
    const timestamp = timestampValue(movement);
    if (timestamp <= countedAt) return;
    const qty = stockUnitQuantity(movement);
    if (type === 'OUTWARD') totals.outwardAfterCountQty += qty;
    if (type === 'FITTED') totals.fittedAfterCountQty += qty;
  });
  Object.keys(totals).forEach((key) => { totals[key] = Math.round(totals[key] * 10000) / 10000; });
  return totals;
}

module.exports = { COUNT_EVENT_TYPES, PRICE_POLICY, countStateForBin, summarizeAuditCounts, movementAfterCount };
