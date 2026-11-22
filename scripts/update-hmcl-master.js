const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const assert = require('assert/strict');
require('dotenv').config({path:process.env.DAKSH_CONFIG_PATH || path.join(process.env.ProgramData || 'C:\\ProgramData','DAKSH','config','daksh.env'),quiet:true});
require('dotenv').config({quiet:true});
const { prisma, withDatabaseTransaction } = require('../services/prisma');
const MasterCatalogue = require('../models/MasterCatalogue');
const PartPriceHistory = require('../models/PartPriceHistory');
const { cleanText, normalizePartNumber } = require('../utils/normalize');
const { applyProductGroup } = require('../utils/productGroupClassifier');

const folder = path.resolve('outputs/hmcl-master-20261106');
const review = JSON.parse(fs.readFileSync(path.join(folder,'source-review.json'),'utf8'));
const equal=(a,b)=>require('util').isDeepStrictEqual(a ?? null,b ?? null);

async function makePlan() {
  assert.equal(review.invalid.length,0,'Source has invalid rows');
  assert.equal(Object.keys(review.conflicts).length,0,'Source has duplicate conflicts');
  const existing = await prisma.masterCatalogue.findMany();
  const byPart = new Map();
  for(const row of existing){const key=normalizePartNumber(row.normalizedPartNumber || row.data.normalizedPartNumber || row.data.partNumber);
    assert.ok(!byPart.has(key),'Duplicate existing catalogue key: '+key);byPart.set(key,row);}
  const sourceKeys = new Set(), changes=[];
  for(const source of review.rows){
    const part=normalizePartNumber(source.partNumber);
    assert.ok(part&&!sourceKeys.has(part),'Normalized source collision: '+part);sourceKeys.add(part);
    const current=byPart.get(part), before=current?.data || {};
    const mapped={partNumber:part,normalizedPartNumber:part,partDescription:cleanText(source.description).toUpperCase(),
      mrp:source.mrp,dlc:source.dlc};
    if(source.sellingPrice!==null)mapped.sellingPrice=source.sellingPrice;
    for(const [column,field] of [['HSN','hsnCode'],['SAC','sacCode'],['Model','model'],['Variant','variant'],['BR Id','brId']]){
      if(source[column])mapped[field]=cleanText(source[column]).toUpperCase();
    }
    if(!current){mapped.activeStatus=true;mapped.activeFlag='Y';mapped.productCategory='UNCATEGORIZED';
      const grouped=applyProductGroup({...mapped},{force:false});mapped.productGroup=grouped.productGroup;mapped.partSubGroup=grouped.partSubGroup;}
    const fields=Object.keys(mapped).filter(key=>!equal(before[key],mapped[key]));
    // Preserve all source details, including explicit blanks, separately from
    // populated master fields; missing source metadata never erases old values.
    mapped.hmclSource=Object.fromEntries(review.headers.map(key=>[key,source[key]]));
    if(!equal(before.hmclSource,mapped.hmclSource))fields.push('hmclSource');
    const priceChanged=Boolean(current)&&(!equal(Number(before.mrp ?? 0),mapped.mrp)||!equal(Number(before.dlc ?? 0),mapped.dlc));
    const descriptionChanged=Boolean(current)&&!equal(before.partDescription,mapped.partDescription);
    changes.push({partNumber:part,sourceRow:source.sourceRow,action:current?(fields.length?'UPDATED':'UNCHANGED'):'ADDED',
      fields,priceChanged,descriptionChanged,zeroPrice:source.mrp===0||source.dlc===0,
      before:{mrp:before.mrp??null,dlc:before.dlc??null,partDescription:before.partDescription||'',
        sellingPrice:before.sellingPrice??null,hsnCode:before.hsnCode||'',model:before.model||'',category:before.productCategory||before.category||''},
      mapped});
  }
  const summary={sourceRows:review.rows.length,invalidRows:review.invalid.length,beforeParts:existing.length,
    added:changes.filter(row=>row.action==='ADDED').length,updated:changes.filter(row=>row.action==='UPDATED').length,
    unchanged:changes.filter(row=>row.action==='UNCHANGED').length,priceChanged:changes.filter(row=>row.priceChanged).length,
    descriptionChanged:changes.filter(row=>row.descriptionChanged).length,zeroPrice:changes.filter(row=>row.zeroPrice).length,
    retainedOutsideSource:Array.from(byPart.keys()).filter(key=>!sourceKeys.has(key)).length};
  summary.expectedParts=summary.beforeParts+summary.added;
  const result={summary,source:review.source,sourceSha256:review.sha256,preparedAt:new Date().toISOString(),changes};
  fs.writeFileSync(path.join(folder,'update-plan.json'),JSON.stringify(result));
  console.log(JSON.stringify(summary));
  return {result,existing};
}

async function apply() {
  assert.equal(require('crypto').createHash('sha256').update(fs.readFileSync(review.source)).digest('hex'),review.sha256,'Source file changed since review');
  const {result,existing}=await makePlan();
  const already=path.join(folder,'applied-result.json');
  if(fs.existsSync(already))throw new Error('This reviewed import already has an application result. Use a new run folder.');
  const history=await prisma.partPriceHistory.findMany();
  const inventoryBefore=await prisma.inventory.findMany({orderBy:{id:'asc'}});
  fs.writeFileSync(path.join(folder,'before-master-and-prices.json.gz'),zlib.gzipSync(JSON.stringify({catalogue:existing,priceHistory:history,inventory:inventoryBefore})));
  const uploadAt=new Date();
  const changed=result.changes.filter(row=>row.action!=='UNCHANGED');
  await withDatabaseTransaction(async()=>{
    for(let offset=0;offset<changed.length;offset+=400){
      const chunk=changed.slice(offset,offset+400);
      await MasterCatalogue.bulkUpsertBy(chunk.map(row=>({...row.mapped,uploadedAt:uploadAt,
        sourceFileName:'HMCL LATEST MASTER.csv',hmclSourceRow:row.sourceRow,hmclSourceSha256:review.sha256})),['normalizedPartNumber']);
      const priceRows=chunk.filter(row=>row.priceChanged||row.action==='ADDED');
      if(priceRows.length){
        await PartPriceHistory.updateMany({normalizedPartNumber:{$in:priceRows.map(row=>row.partNumber)},isCurrentPrice:true},
          {$set:{effectiveTo:uploadAt,isCurrentPrice:false}});
        await PartPriceHistory.insertMany(priceRows.map(row=>({
          partNumber:row.partNumber,normalizedPartNumber:row.partNumber,mrp:row.mapped.mrp,dlc:row.mapped.dlc,
          effectiveFrom:uploadAt,effectiveTo:null,isCurrentPrice:true,uploadedAt:uploadAt,
          sourceFileName:'HMCL LATEST MASTER.csv',hmclImportId:review.sha256
        })));
      }
      if(offset%8000===0)console.log(`Written ${Math.min(offset+chunk.length,changed.length)} / ${changed.length}`);
    }
  },{timeout:600000,attempts:1});
  const after=await prisma.masterCatalogue.findMany();
  const afterByPart=new Map(after.map(row=>[normalizePartNumber(row.normalizedPartNumber||row.data.partNumber),row.data]));
  assert.equal(after.length,result.summary.expectedParts);
  for(const change of result.changes){const actual=afterByPart.get(change.partNumber);assert.ok(actual);
    for(const [key,value] of Object.entries(change.mapped))assert.ok(equal(actual[key],value),`Verification mismatch: ${change.partNumber} ${key}`);}
  const expectedSource=new Set(result.changes.map(row=>row.partNumber));
  for(const row of existing){const part=normalizePartNumber(row.normalizedPartNumber||row.data.partNumber);
    if(!expectedSource.has(part))assert.deepEqual(afterByPart.get(part),row.data);}
  result.summary.afterParts=after.length;result.appliedAt=uploadAt.toISOString();result.verified=true;
  assert.deepEqual(await prisma.inventory.findMany({orderBy:{id:'asc'}}),inventoryBefore,'Audit/scan records changed');
  result.summary.auditRowsPreserved=inventoryBefore.length;
  fs.writeFileSync(already,JSON.stringify(result));
  console.log(JSON.stringify({...result.summary,verified:true}));
}

async function verifyCommittedImport() {
  const result=JSON.parse(fs.readFileSync(path.join(folder,'update-plan.json'),'utf8'));
  const backup=JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(folder,'before-master-and-prices.json.gz'))));
  const after=await prisma.masterCatalogue.findMany();
  const byPart=new Map(after.map(row=>[normalizePartNumber(row.normalizedPartNumber||row.data.partNumber),row.data]));
  assert.equal(after.length,result.summary.expectedParts);
  for(const change of result.changes){const actual=byPart.get(change.partNumber);assert.ok(actual);
    for(const [key,value] of Object.entries(change.mapped))assert.ok(equal(actual[key],value),`Verification mismatch: ${change.partNumber} ${key}`);}
  const sourceKeys=new Set(result.changes.map(row=>row.partNumber));
  for(const row of backup.catalogue){const part=normalizePartNumber(row.normalizedPartNumber||row.data.partNumber);
    if(!sourceKeys.has(part))assert.deepEqual(byPart.get(part),row.data);}
  const prices=await prisma.partPriceHistory.findMany();
  const byId=new Map(prices.map(row=>[row.id,row]));
  for(const row of backup.priceHistory){assert.ok(byId.has(row.id));assert.equal(byId.get(row.id).data.mrp,row.data.mrp);assert.equal(byId.get(row.id).data.dlc,row.data.dlc);}
  assert.equal(prices.length,backup.priceHistory.length+result.summary.added+result.summary.priceChanged);
  if(backup.inventory)assert.deepEqual(await prisma.inventory.findMany({orderBy:{id:'asc'}}),backup.inventory);
  result.summary.afterParts=after.length;result.summary.priceHistoryAdded=prices.length-backup.priceHistory.length;
  result.summary.auditRows=await prisma.inventory.count();
  result.appliedAt=byPart.get(result.changes[0].partNumber).uploadedAt;result.verified=true;
  fs.writeFileSync(path.join(folder,'applied-result.json'),JSON.stringify(result));
  console.log(JSON.stringify({...result.summary,verified:true}));
}

(process.argv.includes('--verify')?verifyCommittedImport():process.argv.includes('--apply')?apply():makePlan()).catch(error=>{console.error(error.message);process.exitCode=1;})
  .finally(()=>prisma.$disconnect());
