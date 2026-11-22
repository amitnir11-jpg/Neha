// Safely applies an HMCL Part Number + MOQ file to the shared Part Master.
// It never creates parts or changes prices, scans, audits, or dealer records.
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: process.env.DAKSH_CONFIG_PATH || undefined, quiet: true });
const MasterCatalogue = require('../models/MasterCatalogue');
const { Prisma, prisma } = require('../services/prisma');
const { cleanText, normalizePartNumber } = require('../utils/normalize');

function parseCsvLine(line) {
  const values = [];
  let value = '';
  let quoted = false;
  const delimiter = line.includes('\t') ? '\t' : ',';
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === '"' && quoted && line[index + 1] === '"') { value += '"'; index += 1; }
    else if (character === '"') quoted = !quoted;
    else if (character === delimiter && !quoted) { values.push(value); value = ''; }
    else value += character;
  }
  values.push(value);
  return values;
}

function headerIndex(headers, accepted) {
  const normalized = headers.map((header) => cleanText(header).toUpperCase());
  return normalized.findIndex((header) => accepted.includes(header));
}

function parseMoq(value, rowNumber) {
  const text = cleanText(value).replace(/,/g, '');
  if (!text) return null;
  const number = Number(text);
  if (!Number.isFinite(number) || number < 0) throw new Error(`Invalid MOQ at source row ${rowNumber}.`);
  return number;
}

async function main() {
  const source = process.argv[2];
  const apply = process.argv.includes('--apply');
  if (!source) throw new Error('Usage: node scripts/update-part-master-moq.js <HMCL CSV path> [--apply]');
  const resolved = path.resolve(source);
  const bytes = fs.readFileSync(resolved);
  const text = bytes.subarray(0, 2).equals(Buffer.from([0xFF, 0xFE])) ? bytes.subarray(2).toString('utf16le') : bytes.toString('utf8');
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2) throw new Error('The MOQ source file contains no part rows.');
  const headers = parseCsvLine(lines[0]);
  const partIndex = headerIndex(headers, ['PART NUMBER', 'PART NO', 'PARTNUMBER']);
  const moqIndex = headerIndex(headers, ['MOQ', 'PRIMARY MOQ', 'MINIMUM ORDER QUANTITY', 'MINIMUM ORDER QTY']);
  const activeIndex = headerIndex(headers, ['ACTIVE FLAG', 'ACTIVE', 'STATUS']);
  if (partIndex < 0 || moqIndex < 0) throw new Error('The file must include Part Number and MOQ columns.');

  const sourceMoq = new Map();
  const blankMoq = [];
  lines.slice(1).forEach((line, index) => {
    const rowNumber = index + 2;
    const row = parseCsvLine(line);
    const partNumber = normalizePartNumber(row[partIndex]);
    if (!partNumber) throw new Error(`Missing Part Number at source row ${rowNumber}.`);
    const moq = parseMoq(row[moqIndex], rowNumber);
    if (moq === null) { blankMoq.push({ partNumber, rowNumber }); return; }
    const active = !['N', 'NO', 'FALSE', '0', 'INACTIVE'].includes(cleanText(row[activeIndex]).toUpperCase());
    const candidate = { moq, rowNumber, active };
    if (sourceMoq.has(partNumber) && sourceMoq.get(partNumber).moq !== moq) {
      const previous = sourceMoq.get(partNumber);
      if (previous.active && !candidate.active) return;
      if (!previous.active && candidate.active) { sourceMoq.set(partNumber, candidate); return; }
      throw new Error(`Conflicting active MOQ for ${partNumber}: ${previous.moq} at source row ${previous.rowNumber}, ${moq} at source row ${rowNumber}.`);
    }
    sourceMoq.set(partNumber, candidate);
  });

  const existing = await prisma.masterCatalogue.findMany({ select: { normalizedPartNumber: true, data: true } });
  const existingByPart = new Map(existing.map((row) => [normalizePartNumber(row.normalizedPartNumber || row.data?.normalizedPartNumber || row.data?.partNumber), row]));
  const updates = [];
  const missing = [];
  sourceMoq.forEach(({ moq, rowNumber }, partNumber) => {
    const current = existingByPart.get(partNumber);
    if (!current) { missing.push({ partNumber, rowNumber }); return; }
    if (Number(current.data?.moq || 0) !== moq) updates.push({ partNumber, moq });
  });
  const summary = { sourceParts: sourceMoq.size, blankMoqRows: blankMoq.length, masterParts: existing.length, matchedParts: sourceMoq.size - missing.length, changedParts: updates.length, unchangedParts: sourceMoq.size - missing.length - updates.length, missingParts: missing.length, applied: false };
  if (apply && updates.length) {
    for (let index = 0; index < updates.length; index += 500) {
      const chunk = updates.slice(index, index + 500);
      const values = chunk.map(({ partNumber, moq }) => Prisma.sql`(${partNumber}, ${moq})`);
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "mastercatalogues" AS master
        SET data = jsonb_set(COALESCE(master.data, '{}'::jsonb), '{moq}', to_jsonb(source.moq), true),
            "updatedAt" = NOW()
        FROM (VALUES ${Prisma.join(values)}) AS source("normalizedPartNumber", moq)
        WHERE master."normalizedPartNumber" = source."normalizedPartNumber"
      `);
      if ((index + 500) % 5000 === 0 || index + 500 >= updates.length) console.log(`Applied ${Math.min(index + 500, updates.length)} of ${updates.length} MOQ updates.`);
    }
    summary.applied = true;
  }
  console.log(JSON.stringify(summary));
  if (missing.length) console.log(JSON.stringify({ missingSample: missing.slice(0, 20) }));
  if (blankMoq.length) console.log(JSON.stringify({ blankMoqSample: blankMoq.slice(0, 20), note: 'Blank source MOQ values were not replaced with zero.' }));
  if (!apply) console.log('Dry run only. Re-run with --apply after reviewing the summary.');
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
