const { randomUUID } = require('crypto');
const { Prisma } = require('@prisma/client');
const { withDatabaseTransaction, getPrismaClient } = require('./prisma');
const Dealer = require('../models/Dealer');

const clean = (value) => String(value ?? '').trim();
const upper = (value) => clean(value).toUpperCase();
const money = (value) => Math.round(Number(value || 0) * 100) / 100;
const paise = (value) => Math.round(Number(value || 0) * 100);
const fromPaise = (value) => Math.round(Number(value || 0)) / 100;

const DEFAULTS = Object.freeze({
  minimumAuditFee: 25000,
  gstRate: 18,
  advanceRate: 75,
  slabs: [
    { minimum: 0, maximum: 2000000, rate: 1.5, label: '₹0 to ₹20,00,000' },
    { minimum: 2000000.01, maximum: null, rate: 1.2, label: 'Above ₹20,00,000' }
  ],
  company: {
    name: 'DAKSH INVENTORY SOLUTION V2',
    address: 'S-2/63, DEEP NAGAR, Benad Road, JHOTWARA, Jaipur, Rajasthan – 302012',
    signatoryName: 'Bineet',
    signatoryTitle: 'Authorized Signatory'
  }
});

function normalizeSettings(input = {}) {
  const baseRate = Number(input.baseRate ?? DEFAULTS.slabs[0].rate);
  const highRate = Number(input.highRate ?? DEFAULTS.slabs[1].rate);
  return {
    baseRate: Number.isFinite(baseRate) && baseRate >= 0 ? baseRate : DEFAULTS.slabs[0].rate,
    highRate: Number.isFinite(highRate) && highRate >= 0 ? highRate : DEFAULTS.slabs[1].rate,
    minimumAuditFee: money(input.minimumAuditFee ?? DEFAULTS.minimumAuditFee),
    gstRate: Number(input.gstRate ?? DEFAULTS.gstRate), advanceRate: Number(input.advanceRate ?? DEFAULTS.advanceRate),
    company: {
      name: clean(input.company?.name || input.companyName || DEFAULTS.company.name),
      address: clean(input.company?.address || input.companyAddress || DEFAULTS.company.address),
      signatoryName: clean(input.company?.signatoryName || input.signatoryName || DEFAULTS.company.signatoryName),
      signatoryTitle: clean(input.company?.signatoryTitle || input.signatoryTitle || DEFAULTS.company.signatoryTitle)
    }
  };
}

async function getQuotationSettings() {
  const rows = await getPrismaClient().$queryRaw(Prisma.sql`SELECT data FROM quotation_settings WHERE id = 'default' LIMIT 1`);
  return normalizeSettings(rows[0]?.data || {});
}

async function saveQuotationSettings(input = {}) {
  const data = normalizeSettings(input);
  await getPrismaClient().$executeRaw(Prisma.sql`INSERT INTO quotation_settings (id, data, "updatedAt") VALUES ('default', ${JSON.stringify(data)}::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, "updatedAt" = NOW()`);
  return data;
}

function applicableSlab(stockValue, slabs = DEFAULTS.slabs) {
  const value = Number(stockValue || 0);
  return slabs.find((slab) => value >= Number(slab.minimum || 0) && (slab.maximum === null || slab.maximum === undefined || value <= Number(slab.maximum))) || slabs[slabs.length - 1];
}

function calculateQuotation(input = {}) {
  const config = normalizeSettings(input.config || {});
  const hasEstimatedStockValue = input.estimatedStockValue !== undefined && input.estimatedStockValue !== null && String(input.estimatedStockValue).trim() !== '';
  const estimatedStockValue = hasEstimatedStockValue ? money(input.estimatedStockValue) : null;
  if (hasEstimatedStockValue && (!Number.isFinite(estimatedStockValue) || estimatedStockValue < 0)) throw new Error('Estimated stock value must be a non-negative amount.');
  const slab = input.rate !== undefined && input.rate !== ''
    ? { rate: Number(input.rate), label: 'Negotiated rate' }
    : applicableSlab(estimatedStockValue, input.slabs || [{ minimum: 0, maximum: 2000000, rate: config.baseRate, label: '₹0 to ₹20,00,000' }, { minimum: 2000000.01, maximum: null, rate: config.highRate, label: 'Above ₹20,00,000' }]);
  const rate = Number(slab.rate);
  if (!Number.isFinite(rate) || rate < 0) throw new Error('Applicable rate is invalid.');
  const minimumAuditFee = input.minimumAuditFee === undefined ? config.minimumAuditFee : money(input.minimumAuditFee);
  const gstRate = input.gstRate === undefined ? config.gstRate : Number(input.gstRate);
  const advanceRate = input.advanceRate === undefined ? config.advanceRate : Number(input.advanceRate);
  if (!hasEstimatedStockValue) {
    return {
      hasEstimatedStockValue: false, estimatedStockValue: null, rate, rateLabel: slab.label || `${rate}%`,
      percentageFee: null, minimumAuditFee, minimumFeeApplied: false, auditFee: null, gstRate, gst: null,
      fixedExpenses: money(input.fixedExpenses), total: null, advanceRate, advanceAmount: null, balanceAmount: null,
      expensesAtActuals: input.expensesAtActuals !== false
    };
  }
  const percentageFee = fromPaise(Math.round(paise(estimatedStockValue) * rate / 100));
  const auditFee = Math.max(percentageFee, minimumAuditFee);
  const gst = fromPaise(Math.round(paise(auditFee) * gstRate / 100));
  const fixedExpenses = money(input.fixedExpenses);
  const total = fromPaise(paise(auditFee) + paise(gst) + paise(fixedExpenses));
  const advanceAmount = fromPaise(Math.round(paise(total) * advanceRate / 100));
  return {
    hasEstimatedStockValue: true, estimatedStockValue, rate, rateLabel: slab.label || `${rate}%`, percentageFee, minimumAuditFee,
    minimumFeeApplied: auditFee > percentageFee, auditFee, gstRate, gst, fixedExpenses, total,
    advanceRate, advanceAmount, balanceAmount: fromPaise(paise(total) - paise(advanceAmount)),
    expensesAtActuals: input.expensesAtActuals !== false
  };
}

function quoteDate(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) throw new Error('Quotation date is invalid.');
  return date;
}

async function nextQuotationNumber(client, date) {
  const year = date.getFullYear();
  // Prisma cannot deserialize PostgreSQL's void return value directly.
  // Project it into a boolean while retaining the transaction-scoped lock.
  await client.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`quotation-number:${year}`})) IS NULL AS locked`);
  const prefix = `QTN-${year}-`;
  const rows = await client.$queryRaw(Prisma.sql`SELECT "quoteNumber" FROM quotations WHERE "quoteNumber" LIKE ${`${prefix}%`} ORDER BY "quoteNumber" DESC LIMIT 1`);
  const current = String(rows[0]?.quoteNumber || '').slice(prefix.length);
  const next = Number.parseInt(current, 10) || 0;
  return `${prefix}${String(next + 1).padStart(4, '0')}`;
}

async function createQuotation(input = {}, actor = {}) {
  const dealerCode = upper(input.dealerCode);
  const dealerName = clean(input.dealerName);
  if (!dealerCode || !dealerName) throw new Error('Dealer code and dealer name are required.');
  const date = quoteDate(input.quotationDate);
  const dealer = await Dealer.findOne({ dealerCode }).lean();
  if (!dealer && input.externalAuthorized !== true) throw new Error('Dealer code is not in Dealer Master. An administrator must explicitly authorize an external quotation.');
  const config = await getQuotationSettings();
  const calculation = calculateQuotation({ ...input, config, rate: input.rateOverrideAuthorized === true ? input.rate : undefined });
  const validityDate = input.validityDate ? quoteDate(input.validityDate) : new Date(date.getTime() + (30 * 24 * 60 * 60 * 1000));
  const id = randomUUID();
  const data = {
    id, dealerCode, dealerName: dealer?.dealerName || dealerName,
    customerType: dealer ? 'DEALER_MASTER' : 'EXTERNAL_AUTHORIZED',
    dealershipAddress: clean(input.dealershipAddress || dealer?.address), city: clean(input.city || dealer?.city),
    state: clean(input.state || dealer?.state), contactPerson: clean(input.contactPerson || dealer?.contactPerson),
    mobileNumber: clean(input.mobileNumber || dealer?.mobileNumber), emailAddress: clean(input.emailAddress || dealer?.email),
    quotationDate: date.toISOString(), validityDate: validityDate.toISOString(), proposedAuditStartDate: clean(input.proposedAuditStartDate),
    auditLocations: clean(input.auditLocations), remarks: clean(input.remarks),
    expensesDescription: clean(input.expensesDescription || 'Travel, lodging and food at actuals.'),
    createdBy: clean(actor.username || actor.name || actor.id || 'admin'), calculation,
    companyProfile: config.company
  };
  return withDatabaseTransaction(async (client) => {
    const quoteNumber = await nextQuotationNumber(client, date);
    data.quoteNumber = quoteNumber;
    await client.$executeRaw(Prisma.sql`INSERT INTO quotations (id, "quoteNumber", "dealerCode", "dealerName", status, "quotationDate", "validityDate", "estimatedStockValue", rate, "auditFee", gst, total, "advanceAmount", "createdBy", data)
      VALUES (${id}, ${quoteNumber}, ${dealerCode}, ${data.dealerName}, 'DRAFT', ${date}, ${validityDate}, ${calculation.estimatedStockValue || 0}, ${calculation.rate}, ${calculation.auditFee || 0}, ${calculation.gst || 0}, ${calculation.total || 0}, ${calculation.advanceAmount || 0}, ${data.createdBy}, ${JSON.stringify(data)}::jsonb)`);
    return { ...data, status: 'DRAFT' };
  });
}

async function findQuotation(id) {
  const rows = await getPrismaClient().$queryRaw(Prisma.sql`SELECT * FROM quotations WHERE id = ${clean(id)} LIMIT 1`);
  if (!rows[0]) return null;
  return { ...(rows[0].data || {}), id: rows[0].id, quoteNumber: rows[0].quoteNumber, status: rows[0].status };
}

async function updateQuotation(id, input = {}, actor = {}) {
  const existing = await findQuotation(id);
  if (!existing) return null;
  if (existing.status === 'APPROVED') throw new Error('Approved quotations are immutable and cannot be edited.');
  const config = await getQuotationSettings();
  const quotationDate = quoteDate(input.quotationDate || existing.quotationDate);
  const validityDate = input.validityDate ? quoteDate(input.validityDate) : quoteDate(existing.validityDate);
  const calculation = calculateQuotation({ ...existing.calculation, ...input, config, rate: input.rate });
  const data = {
    ...existing, ...input,
    id: existing.id, quoteNumber: existing.quoteNumber, dealerCode: upper(input.dealerCode || existing.dealerCode),
    dealerName: clean(input.dealerName || existing.dealerName), quotationDate: quotationDate.toISOString(), validityDate: validityDate.toISOString(),
    calculation, companyProfile: existing.companyProfile || config.company,
    updatedBy: clean(actor.username || actor.name || actor.id || 'admin')
  };
  await getPrismaClient().$executeRaw(Prisma.sql`UPDATE quotations SET "dealerCode" = ${data.dealerCode}, "dealerName" = ${data.dealerName}, "quotationDate" = ${quotationDate}, "validityDate" = ${validityDate}, "estimatedStockValue" = ${calculation.estimatedStockValue || 0}, rate = ${calculation.rate}, "auditFee" = ${calculation.auditFee || 0}, gst = ${calculation.gst || 0}, total = ${calculation.total || 0}, "advanceAmount" = ${calculation.advanceAmount || 0}, data = ${JSON.stringify(data)}::jsonb, "updatedAt" = NOW() WHERE id = ${existing.id}`);
  return { ...data, status: existing.status };
}

module.exports = { DEFAULTS, calculateQuotation, createQuotation, updateQuotation, findQuotation, getQuotationSettings, saveQuotationSettings, normalizeSettings };
