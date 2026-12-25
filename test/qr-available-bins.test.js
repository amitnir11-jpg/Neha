const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { getAvailableQrStock } = require('../services/QrAvailableStockService');
const Inventory = require('../models/Inventory');
const { prisma } = require('../services/prisma');

test('QR bins match positive physical stock, excluding emptied, fitted-away and deleted stock', async()=>{
  let sequence=0;
  const row=(bin,qty,type='INWARD',extra={})=>({_id:String(++sequence),dealerCode:'25225',auditId:'CURRENT',partNumber:'PART-'+bin,
    binLocation:bin,quantity:qty,scanType:type,...extra});
  const rows=[row('A01',1),row('A01',1,'OUTWARD'),row('A4',1),row('A4',1,'FITTED'),
    row('A02',5),row('A03',2),row('A05',6),row('A23',5),row('A24',1),
    row('A2',2,'INWARD',{isDeleted:true}),row('A26',1,'VERIFICATION')];
  const stock=await getAvailableQrStock('25225',{
    resolveCurrentAudit:async(dealer,options)=>{assert.equal(dealer,'25225');assert.equal(options.auditMode,'current');
      return {dealerCode:dealer,auditId:'CURRENT',auditStatus:'ACTIVE'};},
    loadRows:async filter=>{assert.deepEqual(filter,{dealerCode:'25225',auditId:'CURRENT'});return rows;},
    loadLocalParts:async()=>[]
  });
  assert.deepEqual(Array.from(stock.bins.keys()).sort(),['A02','A03','A05','A23','A24']);
  assert.equal(stock.bins.get('A02'),5);
  assert.ok(stock.parts.every(part=>part.qty>0));
});

test('missing or closed audit never exposes historical stock bins',async()=>{
  for(const auditStatus of ['NONE','COMPLETED','ARCHIVED']){
    const stock=await getAvailableQrStock('25225',{
      resolveCurrentAudit:async()=>({dealerCode:'25225',auditStatus}),
      loadRows:async()=>{throw new Error('must not read historical stock');}
    });assert.equal(stock.parts.length,0);assert.equal(stock.bins.size,0);
  }
});

test('the centralized ledger includes positive manual/local stock and ignores empty local bins', async()=>{
  const stock=await getAvailableQrStock('24644',{
    resolveCurrentAudit:async()=>({dealerCode:'24644',auditId:'CURRENT',auditStatus:'ACTIVE'}),
    loadRows:async()=>[],
    loadLocalParts:async()=>[
      { binLocation:'A34', partNumber:'LOCAL-34', quantity:2 },
      { binLocation:'A35', partNumber:'LOCAL-35', quantity:1 },
      { binLocation:'A', partNumber:'OLD', quantity:0 }
    ]
  });
  assert.deepEqual(Array.from(stock.bins.entries()).sort(),[['A34',2],['A35',1]]);
});

test('QR stock query projects only local-part fields needed for bin summaries', async()=>{
  const inventoryFind = Inventory.find;
  const localFindMany = prisma.localPartEntry.findMany;
  let localQuery;
  try {
    Inventory.find = () => ({ sort() { return this; }, async lean() { return []; } });
    prisma.localPartEntry.findMany = async args => {
      localQuery = args;
      return [{
        partNumber: 'LOCAL-1', normalizedPartNumber: 'LOCAL-1',
        partDescription: 'Local part', category: 'Electrical', quantity: 2, binLocation: 'A34'
      }];
    };

    const stock = await getAvailableQrStock('24644', {
      resolveCurrentAudit: async () => ({ dealerCode: '24644', auditId: 'CURRENT', auditStatus: 'ACTIVE' }),
      loadRows: async () => []
    });

    assert.deepEqual(localQuery.select, {
      partNumber: true,
      normalizedPartNumber: true,
      partDescription: true,
      category: true,
      quantity: true,
      binLocation: true
    });
    assert.deepEqual(Array.from(stock.bins.entries()), [['A34', 2]]);
    assert.deepEqual(stock.parts.map(({ partNumber, partDescription, category, binLocation, qty }) =>
      ({ partNumber, partDescription, category, binLocation, qty })), [{
      partNumber: 'LOCAL-1', partDescription: 'Local part', category: 'Electrical', binLocation: 'A34', qty: 2
    }]);
  } finally {
    Inventory.find = inventoryFind;
    prisma.localPartEntry.findMany = localFindMany;
  }
});

test('selected/range bins cannot restore empty, inactive, or other-dealer choices',async()=>{
  const source=fs.readFileSync(require.resolve('../routes/qr.js'),'utf8');
  const from=source.indexOf('async function findBins('),until=source.indexOf('async function findBinParts(',from);
  const context=vm.createContext({cleanCode:value=>String(value||'').trim().toUpperCase(),clean:value=>String(value||''),
    require:request=>{assert.equal(request,'../services/CentralBinService');return {activeLedger:async()=>({bins:[
      {binCode:'A02',dealerCode:'25225'},{binCode:'A03',dealerCode:'25225'}]})};},
    getAvailableQrStock:async()=>({bins:new Map([['A02',5],['A03',2],['INACTIVE',1]]),
      parts:[{binLocation:'A02',category:'HHML Parts'},{binLocation:'A03',category:'HHML Parts'}]}),
    rangeBins:()=>['A','A01','A02','INACTIVE'],naturalBinSort:(a,b)=>a.binCode.localeCompare(b.binCode)});
  vm.runInContext(source.slice(from,until),context);
  const bins=await context.findBins({dealerCode:'25225',selectedBins:['A','A01','A03','INACTIVE']});
  assert.deepEqual(Array.from(bins,row=>row.binCode),['A02','A03']);
  assert.deepEqual(Array.from(bins,row=>row.availableQty),[5,2]);
});

test('automatic bin labels discard stale part numbers and empty bins',async()=>{
  const source=fs.readFileSync(require.resolve('../routes/qr.js'),'utf8');
  const from=source.indexOf('async function hydratePlainBinAvailableParts('),until=source.indexOf('function binQrValue(',from);
  assert.ok(from>=0&&until>from);
  const context=vm.createContext({cleanCode:value=>String(value||'').trim().toUpperCase(),
    findBinParts:async({binLocation})=>binLocation==='A02'?[{partNumber:'ACTUAL',qty:5}]:[]});
  vm.runInContext(source.slice(from,until),context);
  const items=await context.hydratePlainBinAvailableParts([
    {dealerCode:'25225',binLocation:'A02',includeAvailableParts:true,partNumbers:['JUNK']},
    {dealerCode:'25225',binLocation:'A01',includeAvailableParts:true,partNumbers:['OLD']}
  ],{});
  assert.equal(items.length,1);
  assert.deepEqual(Array.from(items[0].partNumbers),['ACTUAL']);
});
