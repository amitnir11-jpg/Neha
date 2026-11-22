// Build-time snapshot of shared part reference data only. Never export users,
// credentials, dealer stock, audits, scans, or settings into the installer.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
require('dotenv').config({ path: process.env.DAKSH_CONFIG_PATH || undefined, quiet: true });
const { prisma } = require('../services/prisma');
const { cataloguePayload } = require('../utils/catalogue');
const { loadPolicy } = require('../services/AccessControlService');

async function main() {
  const destination = process.argv[2];
  if (!destination) throw new Error('A catalogue snapshot destination is required.');
  const rows = await prisma.masterCatalogue.findMany({ select: { data: true } });
  const parts = rows.map(row => ({ ...cataloguePayload(row.data),
    ...(row.data.hmclSource ? { hmclSource: row.data.hmclSource, hmclSourceRow: row.data.hmclSourceRow,
      hmclSourceSha256: row.data.hmclSourceSha256, sourceFileName: row.data.sourceFileName } : {}) }));
  if (!parts.length || parts.some(part => !part.normalizedPartNumber)) {
    throw new Error('The original master catalogue is empty or has invalid part numbers.');
  }
  const { roles } = await loadPolicy();
  const snapshot = { version: 1, exportedAt: new Date().toISOString(), count: parts.length, parts, roles };
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, zlib.gzipSync(JSON.stringify(snapshot)));
  console.log(`Bundled ${parts.length} original catalogue parts.`);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
