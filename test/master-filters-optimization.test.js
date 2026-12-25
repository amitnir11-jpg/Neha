const test = require('node:test');
const assert = require('node:assert/strict');
const normalizer = require('../utils/normalize');
const {
  MASTER_FILTERS_SQL,
  buildMasterFiltersResponse
} = require('../services/MasterFilterService');

function sqlText(value) {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : String(value);
}

function activeCatalogueRow(row) {
  return sqlText(row.activeStatus) !== 'false';
}

function legacyDistinct(rows, field, predicate = () => true) {
  return Array.from(new Set(rows
    .filter(predicate)
    .map((row) => row[field])
    .filter((value) => value !== null && value !== undefined && value !== '')));
}

function legacyCleanList(items) {
  return Array.from(new Set(items.map((item) => String(item || '').trim()).filter(Boolean)))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function buildLegacyResponse({ catalogue, inventory, masterParts }) {
  const activeCatalogue = catalogue.filter(activeCatalogueRow);
  const groupPairs = activeCatalogue
    .filter((row) => row.productGroup !== null && row.productGroup !== undefined && row.productGroup !== '')
    .map(({ productGroup, partSubGroup }) => ({ productGroup, partSubGroup }));
  const groupSubGroups = {};
  groupPairs.forEach((row) => {
    const group = String(row.productGroup || '').trim();
    const subGroup = String(row.partSubGroup || '').trim();
    if (!group || !subGroup) return;
    groupSubGroups[group] = groupSubGroups[group] || [];
    if (!groupSubGroups[group].includes(subGroup)) groupSubGroups[group].push(subGroup);
  });
  Object.keys(groupSubGroups).forEach((group) => {
    groupSubGroups[group] = legacyCleanList(groupSubGroups[group]);
  });
  const totalParts = activeCatalogue.length;
  return {
    success: true,
    categories: legacyCleanList([
      ...legacyDistinct(activeCatalogue, 'productCategory'),
      ...legacyDistinct(inventory, 'category'),
      ...legacyDistinct(inventory, 'productCategory'),
      ...legacyDistinct(masterParts, 'category'),
      ...legacyDistinct(masterParts, 'productCategory')
    ].map(normalizer.normalizeCategory)),
    groups: legacyCleanList([
      ...legacyDistinct(activeCatalogue, 'productGroup'),
      ...legacyDistinct(inventory, 'productGroup')
    ]),
    subGroups: legacyCleanList([
      ...legacyDistinct(activeCatalogue, 'partSubGroup'),
      ...legacyDistinct(inventory, 'partSubGroup')
    ]),
    groupSubGroups,
    models: legacyCleanList(legacyDistinct(activeCatalogue, 'model')),
    years: legacyCleanList(legacyDistinct(activeCatalogue, 'year')),
    totalParts,
    masterCatalogueCount: totalParts
  };
}

function distinctText(rows, field, predicate = () => true) {
  return Array.from(new Set(rows
    .filter(predicate)
    .map((row) => sqlText(row[field]))
    .filter((value) => value !== null && value !== '')));
}

function buildSqlAggregateFixture({ catalogue, inventory, masterParts }) {
  const activeCatalogue = catalogue.filter(activeCatalogueRow);
  return {
    catalogueCategories: distinctText(activeCatalogue, 'productCategory'),
    catalogueGroups: distinctText(activeCatalogue, 'productGroup'),
    catalogueSubGroups: distinctText(activeCatalogue, 'partSubGroup'),
    inventoryCategories: distinctText(inventory, 'category'),
    inventoryProductCategories: distinctText(inventory, 'productCategory'),
    inventoryGroups: distinctText(inventory, 'productGroup'),
    inventorySubGroups: distinctText(inventory, 'partSubGroup'),
    masterCategories: distinctText(masterParts, 'category'),
    masterProductCategories: distinctText(masterParts, 'productCategory'),
    models: distinctText(activeCatalogue, 'model'),
    years: distinctText(activeCatalogue, 'year'),
    groupPairs: activeCatalogue
      .filter((row) => row.productGroup !== null && row.productGroup !== undefined && row.productGroup !== '')
      .map((row) => ({
        productGroup: sqlText(row.productGroup),
        partSubGroup: sqlText(row.partSubGroup)
      }))
      .filter((row, index, rows) => rows.findIndex((item) =>
        item.productGroup === row.productGroup && item.partSubGroup === row.partSubGroup) === index),
    totalParts: activeCatalogue.length
  };
}

test('aggregated master filter response matches legacy results for representative data', () => {
  const fixtures = {
    catalogue: [
      { productCategory: ' hgp ', productGroup: ' Group 2 ', partSubGroup: ' Sub B ', model: 'Model 2', year: '2025', activeStatus: true },
      { productCategory: 'HGP', productGroup: 'Group 2', partSubGroup: 'Sub B', model: 'Model 2', year: '2025', activeStatus: true },
      { productCategory: '  ', productGroup: 'Group 2', partSubGroup: '\t', model: 'Model 10', year: '2024', activeStatus: null },
      { productCategory: 'Hidden', productGroup: 'Hidden', partSubGroup: 'Hidden', model: 'Hidden', year: '2020', activeStatus: false },
      { productCategory: null, productGroup: null, partSubGroup: '', model: '', year: null, activeStatus: 'FALSE' }
    ],
    inventory: [
      { category: 'Parts', productCategory: ' HGP ', productGroup: ' Group 1 ', partSubGroup: ' Sub A ' },
      { category: 'Parts', productCategory: '', productGroup: null, partSubGroup: 'Sub A' },
      { category: null, productCategory: 'Shop', productGroup: 'Group 1', partSubGroup: '' }
    ],
    masterParts: [
      { category: 'Electrical', productCategory: 'Parts' },
      { category: 'Electrical', productCategory: null },
      { category: '', productCategory: 'HGP' }
    ]
  };

  const expected = buildLegacyResponse(fixtures);
  const actual = buildMasterFiltersResponse(buildSqlAggregateFixture(fixtures));
  assert.deepEqual(actual, expected);
  assert.equal(actual.totalParts, 4);
  assert.deepEqual(actual.groupSubGroups['Group 2'], ['Sub B']);
});

test('master filter aggregate SQL avoids full-row reads and aggregates each source table once', () => {
  const sql = MASTER_FILTERS_SQL.sql;
  assert.doesNotMatch(sql, /SELECT\s+\*/i);
  assert.equal((sql.match(/FROM\s+"mastercatalogues"/gi) || []).length, 1);
  assert.equal((sql.match(/FROM\s+"inventories"/gi) || []).length, 1);
  assert.equal((sql.match(/FROM\s+"masterparts"/gi) || []).length, 1);
  assert.match(sql, /array_agg\(DISTINCT/i);
  assert.match(sql, /jsonb_agg\(DISTINCT/i);
  assert.match(sql, /COUNT\(\*\)::int/i);
});

test('master filter category normalization remains the existing normalizer', () => {
  assert.equal(normalizer.normalizeCategory('  HGP  '), 'HGP');
});
