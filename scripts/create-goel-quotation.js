require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { connectDatabase, disconnectDatabase } = require('../services/prisma');
const { createQuotation } = require('../services/QuotationService');
const { quotationPdf } = require('../routes/quotations');

(async () => {
  await connectDatabase();
  try {
    const quotation = await createQuotation({
      dealerCode: '10003', dealerName: 'S. GOEL & GOEL', city: 'Patiala', state: 'Punjab',
      estimatedStockValue: 1500000, rate: 1.5, minimumAuditFee: 25000, gstRate: 18,
      advanceRate: 75, externalAuthorized: true,
      expensesAtActuals: true, expensesDescription: 'Travel, lodging and food: Additional, at actuals.',
      remarks: 'Final fee is subject to verified stock value and agreed commercial conditions.'
    }, { username: 'admin' });
    const output = path.resolve(__dirname, '..', 'Audit Data', `${quotation.quoteNumber}-S-GOEL-AND-GOEL.pdf`);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, quotationPdf(quotation));
    console.log(JSON.stringify({ quotation, pdf: output }, null, 2));
  } finally {
    await disconnectDatabase();
  }
})().catch((error) => { console.error(error); process.exit(1); });
