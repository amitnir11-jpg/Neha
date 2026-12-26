const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');

// This regression uses only the isolated CI database and rolls every fixture
// back; never run hard-deletion tests against a customer/Railway database.
let safe = false;
if (process.env.CI === 'true' && process.env.DATABASE_URL) {
  const url = new URL(process.env.DATABASE_URL);
  safe = ['localhost','127.0.0.1'].includes(url.hostname) && url.port === '5432' && url.pathname === '/daksh_ci';
}
test('permanent dealer cleanup removes 20k+ scoped rows, verifies references and preserves unrelated data', {skip: !safe && 'Dedicated CI PostgreSQL database required'}, async () => {
  const {Prisma,withDatabaseTransaction,disconnectDatabase} = require('../services/prisma');
  const {previewDealer,runDealerCleanup} = require('../services/PermanentDealerCleanupService');
  const code='CLEANUPQA'+randomUUID().slice(0,8).toUpperCase();
  const other=code+'OTHER', id=code+'ID', actorId=code+'ADMIN', auditId=code+'AUDIT';
  const rollback=new Error('Rollback test data');
  const oldSecret=process.env.DEALER_CLEANUP_HMAC_SECRET;
  process.env.DEALER_CLEANUP_HMAC_SECRET='isolated-ci-test-secret-not-live-data';
  try {
    await assert.rejects(withDatabaseTransaction(async db=>{
      await db.dealer.createMany({data:[{id,dealerCode:code,data:{dealerCode:code,dealerName:'Isolated QA'}},{id:other,dealerCode:other,data:{dealerCode:other,dealerName:'Other QA'}}]});
      await db.user.create({data:{id:actorId,username:actorId,data:{username:actorId,role:'super_admin',active:true,approved:true,dealerAccess:[code,other]}}});
      // Keep an unrelated dealer locked while deleting this one. The shared
      // Super Admin already has access to both; 1234-style membership must
      // not be selected arbitrarily by a trigger and block the target cleanup.
      await db.dealer.update({where:{id:other},data:{cleanupStatus:'DELETING'}});
      const bins=Array.from({length:1332},(_,i)=>({id:code+'B'+i,dealerCode:code,data:{dealerCode:code,binCode:'B'+i,active:true}}));
      await db.bin.createMany({data:[...bins,{id:other+'BIN',dealerCode:other,data:{dealerCode:other,binCode:'B0',active:true}}]});
      await db.audit.create({data:{id:code+'AU',dealerCode:code,auditId,status:'ACTIVE',data:{dealerCode:code,auditId,status:'ACTIVE'}}});
      for (let start=0;start<3520;start+=250) {
        const rows=Array.from({length:Math.min(250,3520-start)},(_,j)=>{
          const i=start+j,partNumber=code+'P'+i;return {id:code+'I'+i,scanId:code+'S'+i,dealerCode:code,auditId,partNumber,binLocation:'B0',scanType:'INWARD',data:{dealerCode:code,auditId,partNumber,binLocation:'B0',scanType:'INWARD',qty:1}};
        });
        await db.inventory.createMany({data:rows});
      }
      // The old ordering fails here, because Bin was deleted before these
      // local, catalogue and historical bin references.
      await db.localPartEntry.create({data:{dealerCode:code,partNumber:code+'LOCAL',normalizedPartNumber:code+'LOCAL',partDescription:'QA local',binLocation:'B0',quantity:1,mrp:1,dlc:1,enteredByUserId:actorId,enteredByName:'QA'}});
      await db.masterPart.create({data:{id:code+'PART',dealerCode:code,partNumber:code+'P',data:{dealerCode:code,partNumber:code+'P',binLocation:'B0'}}});
      await db.binLabelPrintLog.create({data:{id:code+'PRINT',dealerCode:code,data:{dealerCode:code,binCode:'B0'}}});
      await db.failedScan.create({data:{id:code+'FAIL',dealerCode:code,status:'PENDING',data:{dealerCode:code,binLocation:'B0',status:'PENDING'}}});
      // Large stock and operational log tables.
      for (let start=0;start<6615;start+=500) await db.dealerStock.createMany({data:Array.from({length:Math.min(500,6615-start)},(_,j)=>({id:code+'ST'+(start+j),dealerCode:code,partNumber:code+'PART'+(start+j),data:{dealerCode:code,qty:1}}))});
      for (let start=0;start<9000;start+=500) await db.scanAuditLog.createMany({data:Array.from({length:Math.min(500,9000-start)},(_,j)=>({id:code+'LOG'+(start+j),dealerCode:code,action:'DELETE',reason:'QA',data:{dealerCode:code}}))});
      await db.masterCatalogue.create({data:{id:other+'MASTER',dealerCode:other,partNumber:other+'P',data:{dealerCode:other,partNumber:other+'P'}}});
      // Ordinary bin protection still rejects a bin with references.
      await db.$executeRawUnsafe('SAVEPOINT ordinary_bin_protection');
      await assert.rejects(db.bin.deleteMany({where:{id:code+'B0'}}));
      await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT ordinary_bin_protection');
      // The new scope gate refuses to approve bins without a locked dealer.
      await db.$executeRawUnsafe('SAVEPOINT unauthorized_bin_cleanup');
      await assert.rejects(db.$queryRaw(Prisma.sql`SELECT daksh_prepare_permanent_bin_cleanup(${code})::text AS verified`));
      await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT unauthorized_bin_cleanup');
      const preview=await previewDealer(id);assert.ok(preview.counts.totalOperationalRecords>20000);
      const progress=[];
      const result=await runDealerCleanup({dealerId:id,previewToken:preview.previewToken,operation:'DELETE_DEALER',confirmed:true,actor:{id:actorId,username:actorId,role:'super_admin'},onProgress:value=>progress.push(value)});
      assert.equal(result.dealerDeleted,true);
      assert.equal(result.remaining.totalOperationalRecords,0);
      assert.equal(await db.dealer.count({where:{id}}),0);
      assert.equal(await db.bin.count({where:{dealerCode:code}}),0);
      assert.equal(await db.bin.count({where:{dealerCode:other}}),1);
      assert.equal(await db.masterCatalogue.count({where:{id:other+'MASTER'}}),1);
      assert.equal(await db.user.count({where:{id:actorId}}),1);
      assert.deepEqual((await db.user.findUnique({where:{id:actorId}})).data.dealerAccess,[other]);
      assert.equal(progress.at(-1).stage,'COMMITTED');
      assert.equal((await db.permanentDealerCleanupAudit.findUnique({where:{jobId:result.jobId}})).status,'SUCCEEDED');
      await db.$executeRawUnsafe('SAVEPOINT retired_dealer_protection');
      await assert.rejects(db.inventory.create({data:{dealerCode:code,data:{dealerCode:code}}}));
      await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT retired_dealer_protection');
      throw rollback;
    },{timeout:120000,attempts:1}),error=>error===rollback);
  }finally{
    if(oldSecret===undefined) delete process.env.DEALER_CLEANUP_HMAC_SECRET; else process.env.DEALER_CLEANUP_HMAC_SECRET=oldSecret;
    await disconnectDatabase();
  }
});
