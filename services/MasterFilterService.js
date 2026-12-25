const { Prisma, getPrismaClient } = require('./prisma');
const normalizer = require('../utils/normalize');

const MASTER_FILTERS_SQL = Prisma.sql`
  WITH catalogue AS (
    SELECT
      COALESCE(array_agg(DISTINCT "data"->>'productCategory') FILTER (
        WHERE "data"->>'productCategory' IS NOT NULL AND "data"->>'productCategory' <> ''
      ), ARRAY[]::text[]) AS "catalogueCategories",
      COALESCE(array_agg(DISTINCT "data"->>'productGroup') FILTER (
        WHERE "data"->>'productGroup' IS NOT NULL AND "data"->>'productGroup' <> ''
      ), ARRAY[]::text[]) AS "catalogueGroups",
      COALESCE(array_agg(DISTINCT "data"->>'partSubGroup') FILTER (
        WHERE "data"->>'partSubGroup' IS NOT NULL AND "data"->>'partSubGroup' <> ''
      ), ARRAY[]::text[]) AS "catalogueSubGroups",
      COALESCE(array_agg(DISTINCT "data"->>'model') FILTER (
        WHERE "data"->>'model' IS NOT NULL AND "data"->>'model' <> ''
      ), ARRAY[]::text[]) AS models,
      COALESCE(array_agg(DISTINCT "data"->>'year') FILTER (
        WHERE "data"->>'year' IS NOT NULL AND "data"->>'year' <> ''
      ), ARRAY[]::text[]) AS years,
      COALESCE(jsonb_agg(DISTINCT jsonb_build_object(
        'productGroup', "data"->>'productGroup',
        'partSubGroup', "data"->>'partSubGroup'
      )) FILTER (
        WHERE "data"->>'productGroup' IS NOT NULL AND "data"->>'productGroup' <> ''
      ), '[]'::jsonb) AS "groupPairs",
      COUNT(*)::int AS "totalParts"
    FROM "mastercatalogues"
    WHERE "data"->>'activeStatus' IS DISTINCT FROM 'false'
  ),
  inventory AS (
    SELECT
      COALESCE(array_agg(DISTINCT "data"->>'category') FILTER (
        WHERE "data"->>'category' IS NOT NULL AND "data"->>'category' <> ''
      ), ARRAY[]::text[]) AS "inventoryCategories",
      COALESCE(array_agg(DISTINCT "data"->>'productCategory') FILTER (
        WHERE "data"->>'productCategory' IS NOT NULL AND "data"->>'productCategory' <> ''
      ), ARRAY[]::text[]) AS "inventoryProductCategories",
      COALESCE(array_agg(DISTINCT "data"->>'productGroup') FILTER (
        WHERE "data"->>'productGroup' IS NOT NULL AND "data"->>'productGroup' <> ''
      ), ARRAY[]::text[]) AS "inventoryGroups",
      COALESCE(array_agg(DISTINCT "data"->>'partSubGroup') FILTER (
        WHERE "data"->>'partSubGroup' IS NOT NULL AND "data"->>'partSubGroup' <> ''
      ), ARRAY[]::text[]) AS "inventorySubGroups"
    FROM "inventories"
  ),
  master_parts AS (
    SELECT
      COALESCE(array_agg(DISTINCT "data"->>'category') FILTER (
        WHERE "data"->>'category' IS NOT NULL AND "data"->>'category' <> ''
      ), ARRAY[]::text[]) AS "masterCategories",
      COALESCE(array_agg(DISTINCT "data"->>'productCategory') FILTER (
        WHERE "data"->>'productCategory' IS NOT NULL AND "data"->>'productCategory' <> ''
      ), ARRAY[]::text[]) AS "masterProductCategories"
    FROM "masterparts"
  )
  SELECT catalogue.*, inventory.*, master_parts.*
  FROM catalogue CROSS JOIN inventory CROSS JOIN master_parts
`;

function cleanList(items = []) {
  return Array.from(new Set((Array.isArray(items) ? items : [])
    .map((item) => String(item || '').trim())
    .filter(Boolean)))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function buildMasterFiltersResponse(aggregates = {}) {
  const groupSubGroups = {};
  for (const row of aggregates.groupPairs || []) {
    const group = String(row?.productGroup || '').trim();
    const subGroup = String(row?.partSubGroup || '').trim();
    if (!group || !subGroup) continue;
    groupSubGroups[group] = groupSubGroups[group] || [];
    if (!groupSubGroups[group].includes(subGroup)) groupSubGroups[group].push(subGroup);
  }
  Object.keys(groupSubGroups).forEach((group) => {
    groupSubGroups[group] = cleanList(groupSubGroups[group]);
  });

  const totalParts = Number(aggregates.totalParts || 0);
  return {
    success: true,
    categories: cleanList([
      ...(aggregates.catalogueCategories || []),
      ...(aggregates.inventoryCategories || []),
      ...(aggregates.inventoryProductCategories || []),
      ...(aggregates.masterCategories || []),
      ...(aggregates.masterProductCategories || [])
    ].map(normalizer.normalizeCategory)),
    groups: cleanList([
      ...(aggregates.catalogueGroups || []),
      ...(aggregates.inventoryGroups || [])
    ]),
    subGroups: cleanList([
      ...(aggregates.catalogueSubGroups || []),
      ...(aggregates.inventorySubGroups || [])
    ]),
    groupSubGroups,
    models: cleanList(aggregates.models || []),
    years: cleanList(aggregates.years || []),
    totalParts,
    masterCatalogueCount: totalParts
  };
}

async function loadMasterFilters() {
  const rows = await getPrismaClient().$queryRaw(MASTER_FILTERS_SQL);
  return buildMasterFiltersResponse(rows[0] || {});
}

module.exports = {
  MASTER_FILTERS_SQL,
  buildMasterFiltersResponse,
  loadMasterFilters
};
