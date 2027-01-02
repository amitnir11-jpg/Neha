const valuation = require('./CentralValuationService');
const Dealer = require('../models/Dealer');
const Audit = require('../models/Audit');
const { normalizePartNumber } = require('../utils/normalize');

const STOCK_SUMMARY_COLUMNS = [
  ['Category', 'category'], ['DMS Value (DLC)', 'dmsValue'], ['Part Lines', 'dmsPartLines'],
  ['Quantity', 'dmsQuantity'], ['Actual Value (DLC)', 'physicalValue'], ['Part Lines', 'physicalPartLines'],
  ['Quantity', 'physicalQuantity'], ['Excess Value (DLC)', 'excessValue'], ['Part Lines', 'excessPartLines'],
  ['Short Value (DLC)', 'shortValue'], ['Part Lines', 'shortPartLines'], ['Net Difference (DLC)', 'netDifference']
].map(([header, key]) => ({ header, key, width: 18 }));

const PARTWISE_COLUMNS = [
  ['Part Number', 'partNumber'], ['Part Description', 'partDescription'], ['Bin Location', 'binLocations'],
  ['System Stock Qty', 'systemStockDisplay'], ['Total Inward Scanned Qty', 'actualInwardScannedQty'],
  ['Outward Qty', 'outwardDeductionQty'], ['Fitted Qty', 'fittedQty'], ['Damage Qty', 'damageDeductionQty'],
  ['Current Physical Qty', 'physicalQty'], ['DLC', 'dlc'], ['DMS Stock Value (DLC)', 'dmsStockValue'],
  ['Current Physical Value (DLC)', 'currentPhysicalStockValueDlc'], ['Variance Qty', 'varianceDisplay'],
  ['Variance Value (DLC)', 'varianceStockValue'], ['Reconciliation Status', 'reconciliationStatus'],
  ['Last Scan (IST)', 'lastScanTime'], ['Source', 'compactScanSources'], ['User', 'compactUsers'],
  ['History', 'transactionHistory']
].map(([header, key]) => ({ header, key, width: /Description|Tracking/.test(header) ? 40 : 24,
  ...(/Qty|^DLC$|Value/.test(header) ? { numFmt: '#,##0.00' } : {}) }));

function matches(row,q) {
  const includes=(value,filter)=>!filter||/^all$/i.test(filter)||String(value||'').toUpperCase().includes(String(filter).toUpperCase());
  if (!includes(row.partNumber,normalizePartNumber(q.partNumber||''))) return false;
  if (!includes(row.category,q.productCategory||q.category)||!includes(row.binLocation,q.bin||q.binLocation)) return false;
  if(!includes(row.productGroup,q.productGroup)||!includes(row.partSubGroup,q.partSubGroup||q.productSubGroup)||!includes(row.model,q.model)||!includes(row.year,q.year))return false;
  if(q.status && !includes(row.status,q.status==='Short'?'Shortage':q.status))return false;
  const varianceType=String(q.varianceType||'').toLowerCase();
  if(varianceType && varianceType!=='all') {
    const checks={matched:row.varianceQty===0,short:row.varianceQty<0,shortage:row.varianceQty<0,excess:row.varianceQty>0,
      extra:!row.uploadedStockPresent&&row.actualQuantity>0,'inventory-addition':!row.uploadedStockPresent&&row.actualQuantity>0,
      'not-scanned':row.dmsQuantity>0&&row.actualQuantity===0,'non-moving':row.dmsQuantity>0&&row.actualQuantity===0,
      damage:Number(row.damageQty)>0};
    if(varianceType in checks ? !checks[varianceType] : !includes(row.status,q.varianceType))return false;
  }
  if(!includes(`${row.movementType||''} ${row.movementStatus||''}`,q.movement||q.movementStatus))return false;
  if(['1','true','yes'].includes(String(q.dealerStockOnly))&&!row.uploadedStockPresent)return false;
  return true;
}
function summaryAliases(v, scope) {
  return {...scope,...v,valuationSummary:v,valuationComplete:v.valuationComplete,
    totalPartsUploaded:v.dmsParts,totalDmsStockQty:v.totalSystemQty,totalActualScannedQty:v.totalPhysicalQty,
    totalMatchedParts:v.matchedSkuCount,totalShortageParts:v.shortageSkuCount,totalExcessParts:v.excessSkuCount,
    totalInventoryValue:v.totalDmsDlcValue,dmsStockValueDLC:v.totalDmsDlcValue,dmsStockValueMRP:v.totalDmsMrpValue,
    actualStockValueDLC:v.totalPhysicalDlcValue,actualStockValueMRP:v.totalPhysicalMrpValue,
    totalActualStockValue:v.totalPhysicalDlcValue,totalDmsStockValue:v.totalDmsDlcValue,
    totalActualMrpValue:v.totalPhysicalMrpValue,totalDmsMrpValue:v.totalDmsMrpValue,
    totalSystemMrpValue:v.totalDmsMrpValue,totalPhysicalMrpValue:v.totalPhysicalMrpValue,
    totalShortageValue:v.totalShortValue,totalExcessValue:v.totalExcessValue,
    dmsStock:v.totalSystemQty,physicalStock:v.totalPhysicalQty,actualStock:v.totalPhysicalQty,
    excess:v.totalExcessQty,short:v.totalShortQty,netDifference:v.totalVarianceQty,
    varianceDlc:v.totalVarianceDlcValue,varianceMrp:v.totalVarianceMrpValue,
    totalScannedButNotInDms:v.totalParts-v.dmsParts,totalScans:v.scanTransactionCount,scanRows:v.scanTransactionCount,
    totalQuantity:v.scanTransactionUnits,uniqueParts:v.totalParts,matched:v.matchedSkuCount,shortage:v.shortageSkuCount,
    totalDealerStockQty:v.totalPhysicalQty,totalPhysicalBinQty:v.totalPhysicalBinQty,totalFittedWorkshopQty:v.totalFittedWorkshopQty,
    mismatchCount:v.shortageSkuCount+v.excessSkuCount,valuationBasis:'DLC'};
}
async function project(query,kind='raw') {
  const snapshot=await valuation.getSnapshot(query);
  const rows=snapshot.rows.filter(r=>matches(r,query));
  const v=rows.length===snapshot.rows.length?snapshot.summary:await valuation.summarizeSelection(snapshot,rows);
  const summary=summaryAliases(v,snapshot.scope);
  const [selectedDealer,selectedAudit]=await Promise.all([
    Dealer.findOne({dealerCode:snapshot.scope.dealerCode}).lean(),Audit.findOne(snapshot.scope).lean()]);
  summary.dealerName=selectedDealer?.dealerName||snapshot.scope.dealerCode;
  const shared={scope:snapshot.scope,filters:query,rows,summary,selectedDealer,selectedAudit,
    valuationSummary:v,priceExceptions:v.priceExceptions,pricingIssues:v.priceExceptions,
    snapshotId:snapshot.snapshotId,calculationVersion:snapshot.calculationVersion,stockCount:v.dmsParts,
    totalRows:rows.length,pricingCoverage:{totalDmsQuantity:v.totalSystemQty,totalActualQuantity:v.totalPhysicalQty,
      totalDmsValue:v.totalDmsDlcValue,totalActualValue:v.totalPhysicalDlcValue},
    validationLog:{totalVarianceQuantity:v.totalVarianceQty,totalVarianceOnDLC:v.totalVarianceDlcValue,totalVarianceOnMRP:v.totalVarianceMrpValue,
      actualStockValueDLC:v.totalPhysicalDlcValue,dmsStockValueDLC:v.totalDmsDlcValue,
      actualStockValueMRP:v.totalPhysicalMrpValue,dmsStockValueMRP:v.totalDmsMrpValue}};
  const partwiseRows=rows.map(r=>{
    const status=r.varianceQty<0?'Short':r.varianceQty>0?'Excess':'Inventory Matched';
    return {...r,
      // Keep the public fields consumed by the existing screens and exports in
      // sync with the snapshot's quantity/value columns.
      physicalQty:r.actualQuantity,actualStock:r.actualQuantity,actualQty:r.actualQuantity,
      physicalBinQty:r.physicalBinQty,binPhysicalQty:r.physicalBinQty,
      actualStockValue:r.actualDlcValue,physicalValueOnDlc:r.actualDlcValue,
      actualMrpValue:r.actualMrpValue,physicalValueOnMrp:r.actualMrpValue,
      systemQty:r.dmsQuantity,dmsQty:r.dmsQuantity,
      binLocations:(r.bins||[]).join(', '),systemStockDisplay:r.dmsQuantity,
      actualInwardScannedQty:r.inwardQty,outwardDeductionQty:r.outwardQty,
      fittedQty:r.fittedWorkshopQty,damageDeductionQty:r.damageQty,
      dmsStockValue:r.dmsDlcValue,currentPhysicalStockValueDlc:r.actualDlcValue,
      varianceDisplay:r.varianceQty,varianceStockValue:r.dlcDifference,
      reconciliationStatus:status,lastScanTime:r.lastScanTime||r.stock?.lastScanTime||'',
      compactScanSources:r.compactScanSources||r.scanSources||r.scanType||'',
      compactUsers:r.compactUsers||r.userName||r.scannedBy||'',
      transactionHistory:r.transactionHistory||'',
      status,action:status,scanTypeAction:status};
  });
  if(kind==='partwise')return {...shared,rows:partwiseRows,columns:PARTWISE_COLUMNS};
  const categories=[];
  for(const category of [...new Set(rows.map(r=>r.category))]) {
    const partRows=rows.filter(r=>r.category===category);
    const totals=await valuation.summarizeSelection(snapshot,partRows);
    categories.push({category,valuationSummary:totals,systemQty:totals.totalSystemQty,physicalQty:totals.totalPhysicalQty,differenceQty:totals.totalVarianceQty,
      differenceMrpValue:totals.totalVarianceMrpValue,differenceDlcValue:totals.totalVarianceDlcValue,
      matched:totals.matchedSkuCount,short:totals.shortageSkuCount,excess:totals.excessSkuCount});
  }
  const matrix=(category,totals)=>({category,dmsValue:totals.totalDmsDlcValue,dmsQuantity:totals.totalSystemQty,dmsPartLines:totals.dmsParts,
    physicalValue:totals.totalPhysicalDlcValue,physicalQuantity:totals.totalPhysicalQty,physicalPartLines:totals.physicalParts,
    excessValue:totals.totalExcessValue,excessPartLines:totals.excessSkuCount,shortValue:totals.totalShortValue,
    shortPartLines:totals.shortageSkuCount,netDifference:totals.totalVarianceDlcValue,valuationComplete:totals.valuationComplete});
  const reconciliationCategory=(category,totals)=>({category,dmsQty:totals.totalSystemQty,actualQty:totals.totalPhysicalQty,
    varianceQty:totals.totalVarianceQty,dmsValue:totals.totalDmsDlcValue,actualValue:totals.totalPhysicalDlcValue,
    shortValue:totals.totalShortValue,excessValue:totals.totalExcessValue,netDifference:totals.totalVarianceDlcValue,
    valuationComplete:totals.valuationComplete,status:totals.valuationComplete?'Calculated':'Incomplete'});
  if(kind==='reconciliation')return {...shared,summary:{...summary,
    totalFastMovingParts:rows.filter(r=>r.uploadedStockPresent&&r.movementStatus==='Fast Moving').length,
    totalSlowMovingParts:rows.filter(r=>r.uploadedStockPresent&&r.movementStatus==='Slow Moving').length,
    totalDeadStockParts:rows.filter(r=>r.uploadedStockPresent&&r.movementStatus==='Dead Stock').length},mismatchRecords:rows.filter(r=>r.varianceQty!==0),
    centralCategoryRows:categories.map(c=>reconciliationCategory(c.category,c.valuationSummary)).concat([{...reconciliationCategory('Grand Total',v),rowType:'grandTotal'}])};
  if(kind==='stock'){
    const matrixRows=categories.map(c=>matrix(c.category,c.valuationSummary)),grandTotal={...matrix('Grand Total',v),rowType:'total'};
    const amount=value=>value===null?'Pending':value.toFixed(2);
    const reconciliationSummary={status:v.finalStatus,remarks:v.valuationComplete?'Calculated from the selected snapshot':'Resolve master price exceptions before certifying valuation',
      rows:[['DMS Stock Value',v.totalDmsDlcValue],['Actual Physical Stock Value',v.totalPhysicalDlcValue],['Variance Value',v.totalVarianceDlcValue],['Shortages Identified',v.totalShortValue],['Excess Stock Identified',v.totalExcessValue],['FINAL NET DIFFERENCE',v.totalVarianceDlcValue]].map(([label,value])=>({label,value,displayValue:amount(value),kind:'currency'}))};
    const metadata=[{label:'Dealer',value:summary.dealerName},{label:'Dealer Code',value:snapshot.scope.dealerCode},
      {label:'Audit ID',value:snapshot.scope.auditId},{label:'Valuation Snapshot',value:snapshot.snapshotId},
      {label:'Calculation',value:snapshot.calculationVersion},{label:'Valuation Status',value:v.finalStatus},
      {label:'Quantity Price Coverage',value:`${v.quantityPriceCoverage}%`},
      {label:'DMS DLC Known Subtotal',value:amount(v.totalDmsDlcValueKnownSubtotal)},{label:'DMS MRP Known Subtotal',value:amount(v.totalDmsMrpValueKnownSubtotal)}];
    return {...shared,rows:matrixRows.concat([grandTotal]),columns:STOCK_SUMMARY_COLUMNS,detailRows:rows,sections:{title:'Stock Summary',metadata,rows:matrixRows,grandTotal,footer:{},reconciliationSummary},
      summary:{...summary,status:v.finalStatus,metadata,footer:{},reconciliationSummary}};
  }
  if(kind==='category'){
    const categoryRow=(category,t)=>({productCategory:category,action:'All',totalScannedParts:t.totalParts,totalScannedQuantity:t.totalPhysicalQty,
      sumPhysicalValueOnMRP:t.totalPhysicalMrpValue,sumPhysicalValueOnDLC:t.totalPhysicalDlcValue,
      sumDmsValueOnMRP:t.totalDmsMrpValue,sumDmsValueOnDLC:t.totalDmsDlcValue,
      sumVarianceOnMRP:t.totalVarianceMrpValue,sumVarianceOnDLC:t.totalVarianceDlcValue,rowType:'subtotal'});
    return {...shared,rows:categories.map(c=>categoryRow(c.category,c.valuationSummary)),grandTotal:categoryRow('Grand Total',v)};
  }
  const selectedParts=new Set(rows.map(row=>row.partNumber));
  const scans=(snapshot.scans||[]).filter(scan=>selectedParts.has(normalizePartNumber(scan.normalizedPartNumber||scan.partNumber||scan.part)));
  return {...shared,summary:[summary],allFinalRows:partwiseRows,finalRows:partwiseRows,scans,categoryRows:categories,
    rawLogRows:scans,binRows:(snapshot.binRows||[]).filter(row=>selectedParts.has(normalizePartNumber(row.partNumber))),openingRows:rows,oilRows:rows.filter(r=>/oil|lube|lubricant/i.test(`${r.category} ${r.partDescription}`)),
    accessoryRows:rows.filter(r=>/accessor/i.test(r.category)),damageRows:scans.filter(r=>r.scanType==='DAMAGE'),
    nonMovingRows:rows.filter(r=>r.dmsQuantity>0&&r.actualQuantity===0),
    highValueNonMovingRows:rows.filter(r=>r.dmsQuantity>0&&r.actualQuantity===0&&r.mrp>=5000).sort((a,b)=>b.mrp-a.mrp),
    dealers:[selectedDealer],audits:[selectedAudit],dealerBackupRows:[selectedDealer]};
}
async function productGroups(query={},options={}) {
  if(!query.auditId)query={...query,auditId:(await require('./InventoryCalculationService').resolveCurrentAudit(query.dealerCode)).auditId};
  const snapshot=await valuation.getSnapshot(query),groups=new Map();
  const selected=snapshot.rows.filter(r=>matches(r,query)&&(!options.q||`${r.productGroup||r.category} ${r.partSubGroup||'GENERAL'}`.toUpperCase().includes(options.q.toUpperCase())));
  for(const row of selected){
    const productGroup=row.productGroup||row.category||'OTHERS',partSubGroup=row.partSubGroup||'GENERAL';
    if(options.q&&!`${productGroup} ${partSubGroup}`.toUpperCase().includes(options.q.toUpperCase()))continue;
    const key=`${productGroup}:${partSubGroup}`;
    if(!groups.has(key))groups.set(key,{productGroup,partSubGroup,parts:[]});groups.get(key).parts.push(row);
  }
  const rows=[];
  for(const group of groups.values()){
    const totals=await valuation.summarizeSelection(snapshot,group.parts);
    const totalScans=group.parts.reduce((sum,r)=>sum+r.scanCount,0);
    rows.push({productGroup:group.productGroup,partSubGroup:group.partSubGroup,totalScans,scanCount:totalScans,
      totalQuantity:totals.totalPhysicalQty,qty:totals.totalPhysicalQty,uniqueParts:totals.totalParts,
      totalDlcValue:totals.totalPhysicalDlcValue,totalMrpValue:totals.totalPhysicalMrpValue,
      totalDlcValueKnownSubtotal:totals.totalPhysicalDlcValueKnownSubtotal,totalMrpValueKnownSubtotal:totals.totalPhysicalMrpValueKnownSubtotal,
      valuationComplete:totals.totalPhysicalDlcValue!==null&&totals.totalPhysicalMrpValue!==null});
  }
  rows.sort((a,b)=>b.totalQuantity-a.totalQuantity||a.productGroup.localeCompare(b.productGroup));
  const v=selected.length===snapshot.rows.length?snapshot.summary:await valuation.summarizeSelection(snapshot,selected);
  return {rows:options.limit?rows.slice(0,options.limit):rows,snapshotId:snapshot.snapshotId,
    totals:{totalScans:rows.reduce((sum,r)=>sum+r.totalScans,0),totalQuantity:v.totalPhysicalQty,totalDlcValue:v.totalPhysicalDlcValue,totalMrpValue:v.totalPhysicalMrpValue}};
}
async function productGroupDetails(query,productGroup,partSubGroup) {
  if(!query.auditId)query={...query,auditId:(await require('./InventoryCalculationService').resolveCurrentAudit(query.dealerCode)).auditId};
  const snapshot=await valuation.getSnapshot(query);
  const selected=snapshot.rows.filter(r=>matches(r,query)&&(r.productGroup||r.category||'OTHERS').toUpperCase()===productGroup.toUpperCase()&&(r.partSubGroup||'GENERAL').toUpperCase()===partSubGroup.toUpperCase());
  const v=await valuation.summarizeSelection(snapshot,selected);
  return {productGroup,partSubGroup,rows:selected.map(r=>({partNumber:r.partNumber,partDescription:r.partDescription,qty:r.actualQuantity,
    binLocation:r.binLocation,dlc:r.dlc,dlcTotal:r.actualDlcValue,mrp:r.mrp,mrpTotal:r.actualMrpValue,scanCount:r.scanCount})),
    totals:{partCount:v.totalParts,totalQty:v.totalPhysicalQty,totalDlcValue:v.totalPhysicalDlcValue,totalMrpValue:v.totalPhysicalMrpValue},snapshotId:snapshot.snapshotId};
}
module.exports={project,summaryAliases,productGroups,productGroupDetails};
