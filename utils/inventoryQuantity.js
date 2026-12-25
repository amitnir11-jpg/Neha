'use strict';

const VOLUME_UNITS = new Set(['L', 'LTR', 'LITRE', 'LITER', 'ML', 'MILLILITRE', 'MILLILITER']);
const PIECE_UNITS = new Set(['EA', 'EACH', 'PC', 'PCS', 'PIECE', 'PIECES', 'BOTTLE', 'BOTTLES', 'SET', 'SETS']);

function cleanUnit(value) {
  const unit = String(value ?? '').trim().toUpperCase().replace(/[.\s_-]+/g, '');
  if (['L', 'LTR', 'LITRE', 'LITER'].includes(unit)) return 'L';
  if (['ML', 'MILLILITRE', 'MILLILITER'].includes(unit)) return 'ML';
  if (PIECE_UNITS.has(unit)) return 'PIECE';
  return unit;
}

function partUnit(part = {}) {
  return part.unitOfMeasurement ?? part.unit ?? part.uom ?? part.stockUnit ?? part.inventoryUnit ?? part.measurementUnit ?? '';
}

function dlcUnit(part = {}) {
  return part.dlcUnit ?? part.dlcUom ?? part.priceUnit ?? part.costUnit ?? part.dlcBasis ?? partUnit(part) ?? '';
}

function convertQuantity(value, sourceUnit, inventoryUnit, part = {}) {
  const source = cleanUnit(sourceUnit);
  const target = cleanUnit(inventoryUnit);
  if (!source || !target || source === target) return { quantity: value, converted: false };
  const sourceIsLitres = ['L', 'LTR', 'LITRE', 'LITER'].includes(source);
  const targetIsLitres = ['L', 'LTR', 'LITRE', 'LITER'].includes(target);
  const sourceIsMl = ['ML', 'MILLILITRE', 'MILLILITER'].includes(source);
  const targetIsMl = ['ML', 'MILLILITRE', 'MILLILITER'].includes(target);
  if (sourceIsLitres && targetIsMl) return { quantity: value * 1000, converted: true };
  if (sourceIsMl && targetIsLitres) return { quantity: value / 1000, converted: true };
  const sizeMl = packSize(part);
  if (sizeMl && (sourceIsLitres || sourceIsMl) && PIECE_UNITS.has(target)) {
    const sourceMl = sourceIsLitres ? value * 1000 : value;
    const bottles = sourceMl / sizeMl;
    if (Number.isSafeInteger(bottles)) return { quantity: bottles, converted: true };
    return { quantity: NaN, converted: false, error: 'DMS volume does not convert to a whole number of Part Master packs' };
  }
  return { quantity: NaN, converted: false, error: `Cannot convert DMS unit ${sourceUnit} to Part Master unit ${inventoryUnit}` };
}

function packSize(part = {}) {
  const raw = part.packSize ?? part.packSizeMl ?? part.packSizeML ?? part.packSizeValue ?? part.pack_size;
  const match = String(raw ?? '').trim().match(/^(\d+(?:\.\d+)?)\s*(ML|MILLILIT(?:RE|ER)|L|LTR|LIT(?:RE|ER))?$/i);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const suffix = cleanUnit(match[2] || '');
  return suffix.startsWith('L') ? amount * 1000 : amount;
}

function allowsFractionalQuantity(part = {}) {
  const unit = cleanUnit(partUnit(part));
  if (PIECE_UNITS.has(unit)) return false;
  if (VOLUME_UNITS.has(unit)) return true;
  const category = String(part.productCategory ?? part.category ?? '').toUpperCase();
  const description = String(part.partDescription ?? part.partName ?? part.description ?? '').toUpperCase();
  return /\bOIL\b|HHML.*(?:OIL|CONSUMABLE)|(?:OIL|CONSUMABLE).*HHML/.test(`${category} ${description}`);
}

function validStockQuantity(value, part = {}) {
  return Number.isFinite(value) && value >= 0 && (allowsFractionalQuantity(part) || Number.isSafeInteger(value));
}

module.exports = { allowsFractionalQuantity, cleanUnit, convertQuantity, dlcUnit, packSize, partUnit, validStockQuantity };
