const express = require('express');
const fs = require('fs');
const path = require('path');
const { jsPDF } = require('jspdf');
const autoTable = require('jspdf-autotable').default;
const auth = require('./auth');
const { Prisma } = require('@prisma/client');
const { getPrismaClient } = require('../services/prisma');
const { calculateQuotation, createQuotation, updateQuotation, findQuotation, getQuotationSettings, saveQuotationSettings } = require('../services/QuotationService');

const router = express.Router();
const clean = (value) => String(value ?? '').trim();
const money = (value) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2 }).format(Number(value || 0));
const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const APPROVED_STAMP_PATH = path.join(__dirname, '..', 'public', 'brand', 'daksh-approved-authorized-seal.png');
const COMPANY_LOGO_PATH = path.join(__dirname, '..', 'public', 'brand', 'logo-report.png');
let approvedStampDataUrl = null;
let companyLogoDataUrl = null;

function approvedStamp() {
  if (!approvedStampDataUrl) approvedStampDataUrl = `data:image/png;base64,${fs.readFileSync(APPROVED_STAMP_PATH).toString('base64')}`;
  return approvedStampDataUrl;
}
function companyLogo() {
  if (!companyLogoDataUrl) companyLogoDataUrl = `data:image/png;base64,${fs.readFileSync(COMPANY_LOGO_PATH).toString('base64')}`;
  return companyLogoDataUrl;
}

function quotationPdf(quote) {
  const c = quote.calculation || {};
  const company = quote.companyProfile || {};
  const companyName = clean(company.name || 'DAKSH INVENTORY SOLUTION V2');
  const signatoryName = clean(company.signatoryName || 'Bineet');
  const signatoryTitle = clean(company.signatoryTitle || 'Authorized Signatory');
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const navy = [23, 53, 88]; const gold = [193, 149, 62]; const pale = [245, 247, 250];
  const date = value => value ? new Date(value).toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' }) : '—';
  const pageBottom = (page) => { doc.setDrawColor(205, 211, 219); doc.setLineWidth(.25); doc.line(16, 278, 194, 278); doc.setTextColor(...navy); doc.setFont('helvetica', 'normal'); doc.setFontSize(6.5); doc.text(`Commercial Proposal  |  ${quote.dealerName || 'Dealer'}  |  Dealer Code ${quote.dealerCode || '—'}`, 16, 283); doc.text(`Page ${page}`, 194, 283, { align: 'right' }); };
  const pageHeader = (page) => {
    doc.setFillColor(...navy); doc.rect(0, 0, 210, 26, 'F'); doc.setFillColor(...gold); doc.rect(0, 26, 210, 1.5, 'F');
    doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(14); doc.text(companyName, 16, 10);
    doc.setFontSize(7); doc.text('INVENTORY AUDIT  /  STOCK VERIFICATION  /  RECONCILIATION', 16, 17);
    pageBottom(page);
  };
  const section = (number, title, y) => { doc.setTextColor(...navy); doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.text(`${number} |`, 18, y); doc.setFont('helvetica', 'normal'); doc.text(title, 25, y); return y + 6; };
  const paragraph = (text, y, width = 176) => { doc.setTextColor(15, 41, 73); doc.setFont('helvetica', 'normal'); doc.setFontSize(7.15); const lines = doc.splitTextToSize(text, width); doc.text(lines, 18, y); return y + lines.length * 3.55; };
  const bullets = (items, y) => items.reduce((next, item) => paragraph(`• ${item}`, next, 176) + 1.1, y);
  const simpleTable = (head, rows, y, options = {}) => {
    autoTable(doc, { startY: y, margin: { left: 18, right: 18 }, head: [head], body: rows, theme: 'plain',
      styles: { font: 'helvetica', fontSize: 7, textColor: [15, 41, 73], cellPadding: { top: 1.55, bottom: 1.55, left: 3, right: 3 } },
      headStyles: { fillColor: navy, textColor: 255, fontStyle: 'bold', fontSize: 7.1 },
      alternateRowStyles: { fillColor: pale }, columnStyles: options.columnStyles || {},
      didDrawCell: data => { if (data.section === 'body' && data.row.index === rows.length - 1 && options.totalRow) { doc.setFont('helvetica', 'bold'); } }
    }); return doc.lastAutoTable.finalY;
  };
  pageHeader(1);
  let y = 41;
  doc.setTextColor(18, 72, 136); doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.text('PART INVENTORY AUDIT QUOTATION', 18, y); y += 6;
  doc.setFontSize(6.4); doc.text(`Proposal Ref: DAKSH/INV/${quote.dealerCode || 'DRAFT'}/${new Date(quote.quotationDate || Date.now()).getFullYear()}-${quote.quoteNumber || 'PREVIEW'}   |   Date: ${date(quote.quotationDate)}`, 18, y); y += 5;
  y = simpleTable(['PROPOSAL SUBMITTED TO', 'SERVICE PROPOSED'], [[`${quote.dealerName || 'Draft quotation'}\nDealer Code: ${quote.dealerCode || '—'}\n${quote.city || ''}`, 'Comprehensive Physical Inventory Audit\nand Stock Reconciliation']], y, { columnStyles: { 0: { cellWidth: 87 }, 1: { cellWidth: 87 } } }) + 6;
  y = section('01', 'Commercial offer', y);
  y = paragraph('The professional fee will be determined using the final verified physical inventory value across all dealership locations, valued at the applicable DLC/NDP rates.', y) + 2;
  y = simpleTable(['FINAL VERIFIED INVENTORY VALUE', 'PROFESSIONAL AUDIT RATE'], [['Up to and including Rs. 20,00,000', '1.5% of total verified stock value'], ['Above Rs. 20,00,000', '1.2% of total verified stock value']], y, { columnStyles: { 0: { cellWidth: 87 }, 1: { cellWidth: 87 } } }) + 3;
  y = paragraph(`Minimum audit fee: Rs. ${Number(c.minimumAuditFee || 25000).toLocaleString('en-IN')}, or the slab-based calculated fee, whichever is higher. GST: ${c.gstRate || 18}% extra. Audit team travel, lodging and food: to be arranged or borne by the dealership, in addition to the audit fee.`, y) + 4;
  y = section('02', 'Illustrative estimate for this dealership', y);
  const estimateRows = c.hasEstimatedStockValue === false ? [
    ['Tentative inventory value', 'To be verified'], [`Applicable audit rate (${c.rate || 0}%)`, 'Final verified stock value'], ['Applicable minimum professional fee', `Rs. ${Number(c.minimumAuditFee || 0).toLocaleString('en-IN')}`], [`GST at ${c.gstRate || 18}%`, 'Additional'], ['ESTIMATED TOTAL (excluding team expenses)', 'To be finalised']
  ] : [
    ['Tentative inventory value', `Rs. ${Number(c.estimatedStockValue || 0).toLocaleString('en-IN')}`], [`Calculated fee at ${c.rate || 0}%`, `Rs. ${Number(c.percentageFee || 0).toLocaleString('en-IN')}`], ['Applicable minimum professional fee', `Rs. ${Number(c.auditFee || c.minimumAuditFee || 0).toLocaleString('en-IN')}`], [`GST at ${c.gstRate || 18}%`, `Rs. ${Number(c.gst || 0).toLocaleString('en-IN')}`], ['ESTIMATED TOTAL (excluding team expenses)', `Rs. ${Number(c.total || 0).toLocaleString('en-IN')}`]
  ];
  y = simpleTable(['DESCRIPTION', 'ESTIMATED AMOUNT'], estimateRows, y, { columnStyles: { 0: { cellWidth: 114 }, 1: { cellWidth: 60, halign: 'right' } }, totalRow: true }) + 3;
  y = paragraph('Final billing is subject to the actual verified stock valuation, applicable minimum fee and any separately borne team expenses.', y) + 3;
  y = section('03', 'Audit coverage & methodology', y);
  bullets(['100% physical verification of spare parts, accessories, lubricants, local parts and other identifiable stock across all designated dealership locations.', 'Barcode-assisted counting of packed items; manual verification of unpacked items with legible part identification.', 'Unidentified parts are excluded. Loose parts require a detailed, advance identification list from the dealership for verification.', 'Comparison of verified physical quantities with the DMS/system stock snapshot available for the audit date.'], y);
  doc.addPage(); pageHeader(2); y = 41;
  y = section('04', 'Dealership readiness and operational controls', y);
  y = bullets(['Provide current DMS stock records, item masters, DLC/NDP valuation data, location information and access to all relevant stores.', 'Nominate one authorized single point of contact for audit coordination, stock clarifications and escalation.', 'Workshop operations may continue with documented issue controls. Restrict purchases and stock transfers during verification; exceptional movements require auditor oversight.', 'A controlled transaction freeze may be required for the final 2–3 days of variance verification. The Store Manager must acknowledge final findings in the agreed format.'], y) + 2;
  y = section('05', 'Final deliverables', y);
  y = bullets(['Consolidated physical stock statement and bucket-wise classification (fresh, dead, damaged and local parts).', 'Location-wise variance report where reliable DMS opening balances are available, plus dealership-level shortages and excess analysis.', 'Management summary of exceptions, observations and practical inventory-control recommendations.'], y) + 2;
  y = section('06', 'Commercial and payment conditions', y);
  y = bullets([`${c.advanceRate || 75}% advance of the estimated invoice amount is payable to reserve audit dates and allocate the audit team.`, 'The balance, with adjustments arising from final verified valuation, must be paid before final reports and data are released.', 'Travel, lodging/ accommodation and meals for the audit team are the dealership’s responsibility and are not included in the estimated audit fee.', 'The audit schedule and staffing will be mutually confirmed after written acceptance and receipt of advance payment.'], y) + 4;
  const boxY = 148; doc.setDrawColor(205, 211, 219); doc.setLineWidth(.3); doc.rect(16, boxY, 178, 87); doc.line(105, boxY, 105, boxY + 87);
  doc.setTextColor(...navy); doc.setFont('helvetica', 'bold'); doc.setFontSize(7); doc.text(`FOR ${companyName}`, 21, boxY + 5); doc.text('DEALERSHIP ACCEPTANCE', 110, boxY + 5);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(14); doc.setTextColor(20, 77, 145); doc.text(signatoryName, 21, boxY + 18); doc.setFontSize(6.7); doc.setTextColor(...navy); doc.text(signatoryTitle, 21, boxY + 23); doc.text('Signature is illustrative; approval required', 21, boxY + 28);
  doc.addImage(approvedStamp(), 'PNG', 21, boxY + 42, 39, 39);
  doc.setFontSize(6.8); doc.text('Authorized name: ____________________', 110, boxY + 16); doc.text('Signature / seal: ___________________', 110, boxY + 25); doc.text('Date: ______________________________', 110, boxY + 34); doc.text(doc.splitTextToSize('We acknowledge the scope, commercials and conditions stated in this proposal.', 72), 110, boxY + 49);
  return Buffer.from(doc.output('arraybuffer'));
}

router.get('/settings', auth.requireAuth, auth.requireAdmin, asyncRoute(async (req, res) => res.json({ success: true, settings: await getQuotationSettings() })));
router.put('/settings', auth.requireAuth, auth.requireAdmin, asyncRoute(async (req, res) => res.json({ success: true, settings: await saveQuotationSettings(req.body || {}) })));
router.get('/dashboard', auth.requireAuth, auth.requireAdmin, asyncRoute(async (req, res) => {
  const rows = await getPrismaClient().$queryRaw(Prisma.sql`SELECT status, total FROM quotations`);
  const summary = rows.reduce((result, row) => { result.total += 1; result.value += Number(row.total || 0); if (row.status === 'DRAFT') result.drafts += 1; if (row.status === 'PENDING_APPROVAL') result.pending += 1; if (row.status === 'APPROVED') result.approved += 1; return result; }, { total: 0, drafts: 0, pending: 0, approved: 0, value: 0 });
  res.json({ success: true, summary });
}));
router.post('/calculate', auth.requireAuth, auth.requireAdmin, asyncRoute(async (req, res) => { const settings = await getQuotationSettings(); res.json({ success: true, calculation: calculateQuotation({ ...(req.body || {}), config: settings }) }); }));
// Preview uses the same PDF builder as saved quotations but deliberately does
// not write a draft or consume a quotation number.
router.post('/preview', auth.requireAuth, auth.requireAdmin, asyncRoute(async (req, res) => {
  const input = req.body || {};
  const settings = await getQuotationSettings();
  const quotationDate = input.quotationDate ? new Date(input.quotationDate) : new Date();
  if (Number.isNaN(quotationDate.getTime())) throw new Error('Quotation date is invalid.');
  const validityDate = input.validityDate ? new Date(input.validityDate) : new Date(quotationDate.getTime() + (30 * 24 * 60 * 60 * 1000));
  if (Number.isNaN(validityDate.getTime())) throw new Error('Validity date is invalid.');
  const quote = {
    quoteNumber: 'PREVIEW', dealerCode: clean(input.dealerCode) || 'DRAFT', dealerName: clean(input.dealerName) || 'Draft quotation',
    dealershipAddress: clean(input.dealershipAddress), city: clean(input.city), state: clean(input.state),
    quotationDate: quotationDate.toISOString(), validityDate: validityDate.toISOString(),
    expensesDescription: clean(input.expensesDescription), calculation: calculateQuotation({ ...input, config: settings }), companyProfile: input.companyProfile || settings.company
  };
  const pdf = quotationPdf(quote);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'inline; filename="Quotation_Preview.pdf"');
  res.setHeader('Cache-Control', 'no-store');
  return res.send(pdf);
}));
router.post('/', auth.requireAuth, auth.requireAdmin, asyncRoute(async (req, res) => {
  const quote = await createQuotation(req.body || {}, req.user || {});
  res.status(201).json({ success: true, quotation: quote, message: `Quotation ${quote.quoteNumber} created as a draft.` });
}));
router.put('/:id', auth.requireAuth, auth.requireAdmin, asyncRoute(async (req, res) => {
  const quote = await updateQuotation(req.params.id, req.body || {}, req.user || {});
  if (!quote) return res.status(404).json({ success: false, message: 'Quotation not found.' });
  res.json({ success: true, quotation: quote, message: `Quotation ${quote.quoteNumber} updated.` });
}));
router.get('/', auth.requireAuth, auth.requireAdmin, asyncRoute(async (req, res) => {
  const rows = await getPrismaClient().$queryRaw(Prisma.sql`SELECT id, "quoteNumber", "dealerCode", "dealerName", status, "quotationDate", "estimatedStockValue", rate, total, "createdBy", data #>> '{calculation,hasEstimatedStockValue}' AS "hasEstimatedStockValue" FROM quotations ORDER BY "quotationDate" DESC, "quoteNumber" DESC LIMIT 200`);
  res.json({ success: true, quotations: rows });
}));
router.patch('/:id/status', auth.requireAuth, auth.requireAdmin, asyncRoute(async (req, res) => { const status = clean(req.body.status).toUpperCase(); if (!['PENDING_APPROVAL', 'APPROVED', 'REJECTED'].includes(status)) throw new Error('Invalid quotation status.'); const quote = await findQuotation(req.params.id); if (!quote) return res.status(404).json({ success: false, message: 'Quotation not found.' }); if (quote.status === 'APPROVED') throw new Error('Approved quotations are immutable.'); const result = await getPrismaClient().$executeRaw(Prisma.sql`UPDATE quotations SET status = ${status}, "updatedAt" = NOW() WHERE id = ${req.params.id}`); if (!result) return res.status(404).json({ success: false, message: 'Quotation not found.' }); return res.json({ success: true, status }); }));
router.get('/:id', auth.requireAuth, auth.requireAdmin, asyncRoute(async (req, res) => { const quote = await findQuotation(req.params.id); if (!quote) return res.status(404).json({ success: false, message: 'Quotation not found.' }); return res.json({ success: true, quotation: quote }); }));
router.get('/:id/pdf', auth.requireAuth, auth.requireAdmin, asyncRoute(async (req, res) => { const quote = await findQuotation(req.params.id); if (!quote) return res.status(404).json({ success: false, message: 'Quotation not found.' }); const pdf = quotationPdf(quote); res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `attachment; filename="${quote.quoteNumber}.pdf"`); return res.send(pdf); }));
router.use((error, req, res, next) => res.status(error.statusCode || 400).json({ success: false, message: error.message || 'Quotation request failed.' }));
module.exports = router;
module.exports.quotationPdf = quotationPdf;
