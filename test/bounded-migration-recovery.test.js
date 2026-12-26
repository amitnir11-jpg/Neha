const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { MIGRATION, recoverBoundedCleanupMigration } = require('../utils/boundedMigrationRecovery');

function harness({rows = [{migration_name: MIGRATION, rolled_back_at: null, logs:'lock timeout'}], results = [{code:0}, {code:0}], initial = {code:1,output:'Error: P3009 '+MIGRATION}} = {}) {
  const calls = [], logs = [], queries = [];
  return { calls, logs, queries, initial, run:()=>recoverBoundedCleanupMigration({
    migration:initial,
    runPrismaCli:async args=>{calls.push(args); return results.shift();},
    prisma:{$queryRaw:async (...args)=>{queries.push(args);return rows;}},
    logger:{warn:value=>logs.push(value),error:value=>logs.push(value)}
  })};
}

test('known failed cleanup migration is rolled back, never marked applied, and deployed again', async()=>{
  const h=harness(); assert.equal((await h.run()).code,0);
  assert.deepEqual(h.calls,[['migrate','resolve','--rolled-back',MIGRATION],['migrate','deploy']]);
  assert.match(h.logs[0],/lock timeout/);
});
test('success and unrelated migration failures are not touched', async()=>{
  for(const initial of [{code:0},{code:1,output:'P3009 another_migration'},{code:1,output:'P3018 '+MIGRATION}]){
    const h=harness({initial}); assert.equal(await h.run(),initial); assert.equal(h.queries.length,0);assert.equal(h.calls.length,0);
  }
});
test('mixed or stale migration history is not resolved automatically', async()=>{
  for(const rows of [[],[{migration_name:'another',rolled_back_at:null}],[{migration_name:MIGRATION,rolled_back_at:null},{migration_name:'another',rolled_back_at:null}]]){
    const h=harness({rows});assert.equal(await h.run(),h.initial); assert.equal(h.calls.length,0);
  }
});
test('persistent failures have a durable retry cap', async()=>{
  const h=harness({rows:[{migration_name:MIGRATION,rolled_back_at:null},{migration_name:MIGRATION,rolled_back_at:new Date()},{migration_name:MIGRATION,rolled_back_at:new Date()}]});
  assert.equal(await h.run(),h.initial);assert.equal(h.calls.length,0);assert.match(h.logs.at(-1),/retry limit/);
});
test('failed resolve stops and a failed retry is returned to startup', async()=>{
  const h=harness({results:[{code:1,output:'resolve refused'}]});
  await assert.rejects(h.run(),/resolve refused/);assert.equal(h.calls.length,1);
  const retry={code:1,output:'P3018 lock timeout'};
  const h2=harness({results:[{code:0},retry]});assert.equal(await h2.run(),retry);assert.equal(h2.calls.length,2);
});
test('database URL in migration diagnostics is redacted', async()=>{
  const h=harness({rows:[{migration_name:MIGRATION,rolled_back_at:null,logs:'postgresql://user:secret@host/db'}]});
  await h.run();assert.doesNotMatch(h.logs.join(' '),/user:secret/);
});
test('failed DDL migration is atomic and lock bounded without disabling guards',()=>{
  const sql=fs.readFileSync('prisma/migrations/'+MIGRATION+'/migration.sql','utf8');
  assert.match(sql,/BEGIN;/);assert.match(sql,/SET LOCAL lock_timeout/);
  assert.match(sql,/SET LOCAL statement_timeout/);assert.match(sql,/COMMIT;\s*$/);
  assert.match(sql,/CREATE OR REPLACE TRIGGER dealer_cleanup_write_guard/);
  assert.doesNotMatch(sql,/DISABLE TRIGGER|DROP TRIGGER|DROP TABLE|TRUNCATE/i);
});

test('PostgreSQL CI recovers actual Prisma P3009 on a separate temporary database', {skip: !(process.env.CI === 'true' && process.env.DATABASE_URL && (()=>{const u=new URL(process.env.DATABASE_URL);return ['localhost','127.0.0.1'].includes(u.hostname)&&u.port==='5432'&&u.pathname==='/daksh_ci';})())}, async()=>{
  const {PrismaClient}=require('@prisma/client');
  const {spawnSync}=require('node:child_process');
  const {randomBytes}=require('node:crypto');
  const name='daksh_recovery_'+randomBytes(6).toString('hex');
  const admin=new PrismaClient();
  const url=new URL(process.env.DATABASE_URL);url.pathname='/'+name;
  let isolated;
  try {
    // This creates a new synthetic database in the disposable CI service.
    await admin.$executeRawUnsafe('CREATE DATABASE "'+name+'"');
    isolated=new PrismaClient({datasourceUrl:url.href});
    const cli=require.resolve('prisma/build/index.js');
    const runPrismaCli=async args=>{
      const child=spawnSync(process.execPath,[cli,...args],{env:{...process.env,DATABASE_URL:url.href},encoding:'utf8',timeout:150000,maxBuffer:2*1024*1024});
      if(child.error)throw child.error;
      return {code:child.status,output:child.stdout+'\n'+child.stderr};
    };
    const applied=await runPrismaCli(['migrate','deploy']);assert.equal(applied.code,0,applied.output);
    // Simulate interrupted bookkeeping after partial/complete idempotent DDL;
    // no production migration history is touched.
    const changed=await isolated.$executeRaw`UPDATE "_prisma_migrations" SET finished_at=NULL, logs='simulated interruption' WHERE migration_name=${MIGRATION} AND finished_at IS NOT NULL`;
    assert.equal(changed,1);
    const failed=await runPrismaCli(['migrate','deploy']);assert.notEqual(failed.code,0);assert.match(failed.output,/P3009/);
    const recovered=await recoverBoundedCleanupMigration({migration:failed,runPrismaCli,prisma:isolated,logger:{warn(){},error(){}}});
    assert.equal(recovered.code,0,recovered.output);
    const rows=await isolated.$queryRaw`SELECT finished_at, rolled_back_at FROM "_prisma_migrations" WHERE migration_name=${MIGRATION}`;
    assert.equal(rows.filter(row=>row.finished_at!=null && row.rolled_back_at==null).length,1);
    assert.equal(rows.filter(row=>row.rolled_back_at!=null).length,1);
  }finally{
    if(isolated)await isolated.$disconnect();
    await admin.$disconnect();
  }
});
