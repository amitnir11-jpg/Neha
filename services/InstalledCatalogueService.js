const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { randomUUID } = require('crypto');
const { prisma } = require('./prisma');

async function ensureInstalledCatalogue(options = {}) {
  const database = options.database || prisma;
  const file = options.file || path.join(__dirname, '..', 'assets', 'default-catalogue.json.gz');
  const snapshot = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
  if (snapshot.version !== 1 || !Array.isArray(snapshot.parts) || !snapshot.count
    || snapshot.parts.length !== snapshot.count
    || snapshot.parts.some(part => !part.normalizedPartNumber || !part.partNumber)) {
    throw new Error('The bundled master catalogue is invalid. Run the latest installer again.');
  }
  return database.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(692436817) IS NULL AS locked`;
    // Copy role defaults from the original, never its user-specific grants.
    // Existing local policies and imported/edited catalogues remain authoritative.
    const policyKey = 'access_control_policy_v1';
    if (!await tx.setting.findFirst({ where: { key: policyKey } })) {
      await tx.setting.create({ data: { key: policyKey,
        data: { key: policyKey, value: { version: 2, roles: snapshot.roles || {}, users: {} } } } });
    }
    if (await tx.masterCatalogue.count()) return { seeded: false };
    for (let offset = 0; offset < snapshot.parts.length; offset += 500) {
      const rows = snapshot.parts.slice(offset, offset + 500).map(part => {
        const id = randomUUID();
        return { id, partNumber: part.partNumber, normalizedPartNumber: part.normalizedPartNumber,
          data: { ...part, id, _id: id } };
      });
      await tx.masterCatalogue.createMany({ data: rows });
    }
    console.log(`Installed original master catalogue (${snapshot.count} parts).`);
    return { seeded: true, count: snapshot.count };
  }, { timeout: 120000, maxWait: 120000 });
}

module.exports = { ensureInstalledCatalogue };
