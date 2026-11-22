// Deactivate Bin Master locations with no current-audit available stock.
// This preserves the Bin record and its history; it only removes it from active pickers.
// Usage: node scripts/deactivate-empty-bins.js DEALER_CODE
require('dotenv').config();

const { syncBinsWithCurrentStock } = require('../services/DealerBinService');
const { disconnectDatabase } = require('../services/prisma');

async function main() {
  const dealerCode = String(process.argv[2] || '').trim().toUpperCase();
  if (!dealerCode) throw new Error('Usage: node scripts/deactivate-empty-bins.js DEALER_CODE');
  const result = await syncBinsWithCurrentStock(dealerCode);
  process.stdout.write(`Dealer ${dealerCode}: deactivated ${result.deactivated.length} empty bin(s)${result.deactivated.length ? ` (${result.deactivated.join(', ')})` : ''}; activated ${result.activated.length} stocked bin(s).\n`);
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; })
  .finally(() => disconnectDatabase());
