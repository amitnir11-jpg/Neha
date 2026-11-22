const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../public/js/runtime.js'),'utf8');
function storage() {
  const values = new Map();
  return {get length(){return values.size;},key:index=>Array.from(values.keys())[index] ?? null,
    getItem:key=>values.get(key) ?? null,setItem:(key,value)=>values.set(key,String(value)),removeItem:key=>values.delete(key),clear:()=>values.clear()};
}
function browser(serverVersion) {
  const localStorage=storage(),sessionStorage=storage();let reloads=0;
  const window={localStorage,sessionStorage,DAKSH_CONFIG:{appVersion:serverVersion},
    location:{reload:()=>reloads++,protocol:'https:',hostname:'127.0.0.1'},addEventListener(){}};
  const context=vm.createContext({window,localStorage,sessionStorage,navigator:{},console});
  vm.runInContext(source,context);
  return {window,localStorage,sessionStorage,reloads:()=>reloads};
}
for (const remember of [false,true]) {
  test(`version refresh preserves a login created during cache cleanup (remember=${remember})`,async()=>{
    const app=browser('99.0.0');
    // Login may finish after version cleanup starts, before it reloads the page.
    const selected=remember?app.localStorage:app.sessionStorage;
    selected.setItem('dakshToken','valid-session-token');
    selected.setItem('dakshUser',JSON.stringify({username:'daksh',role:'super_admin'}));
    selected.setItem('dakshSessionPersistence',remember?'remember':'session');
    selected.setItem('dakshReportCache','old-cache');
    selected.setItem('other-app-state','keep');
    app.localStorage.setItem('dakshAssignedDealers','[]');
    app.localStorage.setItem('dakshActiveDealerId:daksh','D1');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(app.reloads(),1);
    assert.equal(selected.getItem('dakshToken'),'valid-session-token');
    assert.equal(JSON.parse(selected.getItem('dakshUser')).username,'daksh');
    assert.equal(selected.getItem('dakshSessionPersistence'),remember?'remember':'session');
    assert.equal(selected.getItem('dakshReportCache'),null);
    assert.equal(selected.getItem('other-app-state'),'keep');
    assert.equal(app.localStorage.getItem('dakshActiveDealerId:daksh'),'D1');
    if(!remember)assert.equal(app.localStorage.getItem('dakshToken'),null,'session-only login must remain session-only');
    await app.window.DAKSH_RUNTIME.clearCacheAndReload();
    assert.equal(selected.getItem('dakshToken'),'valid-session-token','manual Clear Cache must also keep the login');
    await app.window.DAKSH_RUNTIME.refreshForVersionMismatch('99.0.0');
    assert.equal(app.reloads(),2,'same mismatch must not create a reload loop');
  });
}
test('matching releases do not reload or clear the login',async()=>{
  const version=require('../version.json').version;
  const app=browser(version);app.sessionStorage.setItem('dakshToken','valid');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(app.reloads(),0);assert.equal(app.sessionStorage.getItem('dakshToken'),'valid');
});
test('pagehide sends a best-effort notice without ending a session on refresh',()=>{
  const app=fs.readFileSync(require.resolve('../public/js/app.js'),'utf8');
  const ui=fs.readFileSync(require.resolve('../public/ui.js'),'utf8');
  const auth=fs.readFileSync(require.resolve('../routes/auth.js'),'utf8');
  assert.match(app,/browserCloseNotice: true/);
  assert.match(ui,/browserCloseNotice: true/);
  assert.match(auth,/req\.body\?\.browserCloseNotice === true/);
  assert.match(auth,/await authSessions\.browserCloseNotice\(claims\.id, claims\.sid, req\)/);
});
test('package, server release, runtime, and worker versions agree',()=>{
  const version=require('../version.json').version;
  assert.equal(require('../package.json').version,version);
  for(const text of [source,fs.readFileSync(require.resolve('../public/sw.js'),'utf8')]){
    assert.equal(text.match(/const APP_VERSION = '([^']+)'/)[1],version);
  }
});
