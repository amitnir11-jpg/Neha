const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {cataloguePayload}=require('../utils/catalogue');
const {exportRow,EXPORT_COLUMNS}=require('../utils/partMasterExport');
const {preserveVerifiedPrices}=require('../utils/catalogueUpload');

test('HMCL selling price, DLP/DLC and source details remain distinct',()=>{
  const data={partNumber:'00123S',normalizedPartNumber:'00123S',partDescription:'SUPPLIER PART',
    mrp:15,dlc:12.52,moq:5,sellingPrice:12.71,hsnCode:'00123456',sacCode:'9987',model:'MODEL',variant:'VARIANT',brId:'BR',
    hmclSource:{SKU:'SUPPLIER PART-00123S','Effective To':''},hmclSourceRow:2,sourceFileName:'HMCL LATEST MASTER.csv'};
  const payload=cataloguePayload(data);
  assert.equal(payload.mrp,15);assert.equal(payload.dlc,12.52);assert.equal(payload.moq,5);assert.equal(payload.sellingPrice,12.71);
  assert.equal(payload.hsnCode,'00123456');assert.equal(payload.variant,'VARIANT');
  const row=exportRow({data});
  assert.equal(row.hsnCode,'00123456');assert.equal(row.moq,5);assert.equal(row.sellingPrice,12.71);assert.equal(row.sourceSku,data.hmclSource.SKU);
  assert.equal(row.sourceFileName,'HMCL LATEST MASTER.csv');
  assert.ok(EXPORT_COLUMNS.some(column=>column.key==='hsnCode'));
  assert.ok(EXPORT_COLUMNS.some(column=>column.key==='sellingPrice'));
  assert.ok(EXPORT_COLUMNS.some(column=>column.key==='moq'));
});

test('missing selling price remains blank while an explicit zero remains zero',()=>{
  assert.equal(cataloguePayload({partNumber:'A'}).sellingPrice,null);
  assert.equal(cataloguePayload({partNumber:'A',sellingPrice:''}).sellingPrice,null);
  assert.equal(cataloguePayload({partNumber:'A',sellingPrice:0}).sellingPrice,0);
  assert.equal(exportRow({data:{partNumber:'A'}}).sellingPrice,'');
});

test('MOQ is returned as a numeric Part Master field',()=>{
  assert.equal(cataloguePayload({partNumber:'MOQ-5',moq:'5'}).moq,5);
  assert.equal(exportRow({data:{partNumber:'MOQ-5',moq:0}}).moq,0);
});

test('catalogue workflows keep established MOQ values locked',()=>{
  const upload=fs.readFileSync(require.resolve('../utils/catalogueUpload'),'utf8');
  assert.match(upload,/const \{ moq, \.\.\.updateWithoutMoq \} = row\.mapped/);
  assert.match(upload,/\$setOnInsert: \{ moq \}/);
  assert.match(upload,/const establishedMoqByPart = new Map\(\)/);
  assert.match(upload,/row\.mapped\.moq = establishedMoqByPart\.get/);
});

test('catalogue imports never replace a verified MRP or DLC with supplier zero',()=>{
  const rows=[
    {mapped:{partNumber:'20B1110S',normalizedPartNumber:'20B1110S',mrp:0,dlc:0}},
    {mapped:{partNumber:'06179KZAW00S',normalizedPartNumber:'06179KZAW00S',mrp:375,dlc:0}}
  ];
  const protectedFields=preserveVerifiedPrices(rows,[
    {partNumber:'20B1110S',normalizedPartNumber:'20B1110S',mrp:420,dlc:351.5},
    {partNumber:'06179KZAW00S',normalizedPartNumber:'06179KZAW00S',mrp:345,dlc:284.75}
  ]);
  assert.equal(protectedFields,3);
  assert.deepEqual(rows.map(row=>[row.mapped.mrp,row.mapped.dlc]),[[420,351.5],[375,284.75]]);
});
