const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { ensureInstalledCatalogue } = require('../services/InstalledCatalogueService');

test('installed catalogue seeds reference parts and role defaults without user grants', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(),'daksh-catalogue-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  const file = path.join(folder,'seed.gz');
  fs.writeFileSync(file,zlib.gzipSync(JSON.stringify({version:1,count:1,
    parts:[{partNumber:'20K',normalizedPartNumber:'20K',mrp:100,dlc:80}],
    roles:{admin:{'tab:dashboard':{show:true,view:true}}}})));
  let rows=[], policy=null;
  const tx = {$queryRaw:async()=>[],
    masterCatalogue:{count:async()=>rows.length,createMany:async({data})=>{rows.push(...data);}},
    setting:{findFirst:async()=>policy,create:async({data})=>{policy=data;}}};
  const database = {$transaction:callback=>callback(tx)};
  assert.equal((await ensureInstalledCatalogue({database,file})).count,1);
  assert.equal(rows[0].data.dlc,80);
  assert.deepEqual(policy.data.value.users,{});
  assert.equal(policy.data.value.roles.admin['tab:dashboard'].view,true);
  rows[0].data.mrp=150;
  policy.data.value.roles={};
  assert.equal((await ensureInstalledCatalogue({database,file})).seeded,false);
  assert.equal(rows.length,1);
  assert.equal(rows[0].data.mrp,150,'repair must preserve prices edited on the installed PC');
  assert.deepEqual(policy.data.value.roles,{},'repair must preserve local access rules');
});
