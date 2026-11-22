// Runs only against a disposable installed-app test database on a nonstandard port.
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const zlib = require('zlib');
const crypto = require('crypto');

async function main() {
  const base = process.argv[2], dataRoot = process.argv[3], application = process.argv[4];
  if (!/^http:\/\/127\.0\.0\.1:3363$/.test(base || '') || !dataRoot || !application
    || !path.basename(dataRoot).startsWith('workflow-test-')) {
    throw new Error('Use the dedicated port 3363 and a disposable workflow-test-* data folder.');
  }
  const settings = Object.fromEntries(fs.readFileSync(path.join(dataRoot,'settings.env'),'utf8')
    .trim().split(/\r?\n/).map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)];}));
  const seed = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(application,'assets','default-catalogue.json.gz'))));
  let token = '';
  async function api(route, body, overrideToken = token) {
    const response = await fetch(base + route, {method: body ? 'POST':'GET',
      headers:{'Content-Type':'application/json',Authorization:`Bearer ${overrideToken}`},
      body:body?JSON.stringify(body):undefined});
    const result = await response.json();
    assert.ok(response.ok, route + ': ' + result.message);
    assert.notEqual(result.success,false,route + ': ' + result.message);
    return result;
  }
  const owner = await api('/api/auth/login',{username:'admin',password:settings.ADMIN_PASSWORD});
  token = owner.token;
  assert.equal(owner.user.role,'super_admin');
  const master = await api('/api/master/search?limit=10');
  assert.equal(master.total,seed.parts.filter(part=>part.activeStatus!==false).length);
  assert.equal(master.parts.length,10);
  const query = await api('/api/master/search?partNumber=20K&limit=10');
  assert.ok(query.total>0,'20K must find original catalogue parts');
  const suggestions = await api('/api/master/suggestions?q=20K');
  assert.ok(suggestions.suggestions.length>0,'part master suggestions must work before dealer setup');
  for (const part of [seed.parts[0],seed.parts[Math.floor(seed.parts.length/2)],seed.parts.at(-1)]) {
    const result = await api('/api/master/search?partNumber='+encodeURIComponent(part.partNumber)+'&limit=100');
    const matched = result.parts.find(row=>row.partNumber===part.partNumber);
    assert.ok(matched,part.partNumber);
    assert.equal(matched.mrp,part.mrp);
    assert.equal(matched.dlc,part.dlc);
  }
  const suffix = Date.now().toString(36), dealerCode = `WF${suffix}`.toUpperCase();
  const password = crypto.randomBytes(20).toString('hex');
  const createdUser = await api('/api/users',{username:`auditor${suffix}`,email:`auditor${suffix}@example.test`,
    name:'Packaged workflow auditor',role:'audit_user',password,dealerAccess:[dealerCode],active:true,approved:true});
  const userId = createdUser.user.id || createdUser.user._id;
  const createdDealer = await api('/api/master/dealers',{dealerCode,dealerName:'Packaged workflow dealer',auditUserId:userId});
  assert.equal(createdDealer.dealer.auditUserId,userId);
  const list = await api('/api/master/dealers');
  assert.ok(list.dealers.some(dealer=>dealer.dealerCode===dealerCode));
  const users = await api('/api/users');
  assert.ok(users.users.some(user=>(user.id||user._id)===userId));
  const audit = await api('/api/audit',{dealerCode,dealerName:'Packaged workflow dealer',auditName:'First audit',auditStatus:'ACTIVE'});
  assert.equal(audit.audit.auditUserId,userId);
  assert.equal(audit.audit.auditorUsername,createdUser.user.username);
  const active = await api('/api/audit/active?dealerCode='+dealerCode);
  assert.equal(active.auditId,audit.audit.auditId);
  const refreshed = await api('/api/master/dealers');
  const dealer = refreshed.dealers.find(row=>row.dealerCode===dealerCode);
  assert.equal(dealer.currentAuditId,audit.audit.auditId);
  assert.equal(dealer.auditStatus,'ACTIVE');
  assert.equal(dealer.auditUserId,userId);
  const auditor = await api('/api/auth/login',{username:createdUser.user.username,password});
  assert.ok(auditor.assignedDealers.some(row=>row.dealerCode===dealerCode));
  const auditorActive = await api('/api/audit/active?dealerCode='+dealerCode,null,auditor.token);
  assert.equal(auditorActive.auditId,audit.audit.auditId);
  const dashboard = await api('/api/scans/dashboard?dealerCode='+dealerCode);
  assert.equal(dashboard.activeAudit.auditId,audit.audit.auditId);
  const policy = await api('/api/access-control/policy');
  assert.deepEqual(policy.policy.roles,seed.roles);
  assert.deepEqual(policy.policy.users,{});
  console.log(JSON.stringify({passed:true,catalogueParts:master.total,search20K:query.total,
    suggestions:suggestions.suggestions.length,userCreated:true,dealerListed:true,auditStarted:true,
    assignedAuditorPreserved:true,auditorDealerVisible:true,dashboardLoaded:true,originalRoleDefaults:true},null,2));
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
