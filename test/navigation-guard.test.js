const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
function fixture() {
  const windowEvents={},documentEvents={},rendered=[];
  const field={name:'part',id:'part',type:'text',value:'',readOnly:false};
  const form={id:'masterEntryForm',dataset:{},isConnected:true,querySelectorAll:()=>[field],reportValidity:()=>true};
  field.closest=()=>form;
  const buttons=['stay','discard','save'].map(choice=>({dataset:{choice},disabled:false,focus(){}}));
  const error={textContent:''};
  const modal={style:{},querySelector:selector=>selector==='[data-error]'?error:buttons.find(b=>selector.includes(`"${b.dataset.choice}"`)),querySelectorAll:()=>buttons};
  const doc={activeElement:field,body:{appendChild(){}},getElementById:()=>modal,createElement:()=>modal,
    addEventListener:(name,fn)=>documentEvents[name]=fn};
  const location={href:'https://localhost/dashboard',assign(){}};
  const entries=[{state:null,url:location.href}];let index=0;
  const history={get state(){return entries[index].state;},replaceState(state,title,url){entries[index]={state,url};location.href=new URL(url,location.href).href;},
    pushState(state,title,url){entries.splice(index+1);entries.push({state,url});index++;location.href=new URL(url,location.href).href;},
    go(delta){setTimeout(()=>{index+=delta;if(index<0||index>=entries.length)throw Error('History out of bounds');location.href=new URL(entries[index].url,location.href).href;windowEvents.popstate({state:entries[index].state});},0);}};
  const window={addEventListener:(name,fn)=>windowEvents[name]=fn,location};
  vm.runInNewContext(fs.readFileSync('public/js/navigation-guard.js','utf8'),{window,document:doc,history,location,URL,Date,Promise,Set,Map,WeakMap,setTimeout,console});
  const nav=window.DAKSH_NAV;
  const render=view=>{rendered.push(view);nav.commitView(view,render);};
  nav.commitView('dashboard',render);
  function edit(value){documentEvents.focusin({target:field});field.value=value;documentEvents.input({target:field});}
  async function choose(choice){await modal.onclick({target:{closest:()=>({dataset:{choice}})}});}
  return {nav,history,render,rendered,form,field,edit,choose,modal,error,windowEvents,documentEvents,entries,get index(){return index;}};
}
test('Back and Forward render one application page without creating extra entries',async()=>{
  const f=fixture();f.render('scan');f.render('reports');const count=f.entries.length;
  f.history.go(-1);await tick(20);assert.equal(f.rendered.at(-1),'scan');
  f.history.go(1);await tick(20);assert.equal(f.rendered.at(-1),'reports');assert.equal(f.entries.length,count);
});
test('first application Back uses the dashboard boundary',async()=>{
  const f=fixture();f.history.go(-1);await tick(20);assert.equal(f.rendered.at(-1),'dashboard');
});
test('Stay restores history position and preserves all entered values',async()=>{
  const f=fixture();f.render('scan');f.edit('PART-123');const old=f.index;
  f.history.go(-1);await tick(25);assert.equal(f.index,old);assert.equal(f.modal.style.display,'flex');
  await f.choose('stay');assert.equal(f.field.value,'PART-123');assert.equal(f.nav.hasUnsaved(),true);assert.equal(f.index,old);
});
test('Leave Without Saving discards the entry and performs exactly one Back',async()=>{
  const f=fixture();f.render('scan');f.edit('PART-123');const old=f.index;
  f.history.go(-1);await tick(25);await f.choose('discard');await tick(20);
  assert.equal(f.index,old-1);assert.equal(f.field.value,'');assert.equal(f.nav.hasUnsaved(),false);
});
test('refresh warning appears only while the form differs from its baseline',()=>{
  const f=fixture();let warned=0;const event={preventDefault(){warned++;}};
  f.windowEvents.beforeunload(event);assert.equal(warned,0);
  f.edit('PART-1');f.windowEvents.beforeunload(event);assert.equal(warned,1);
  f.edit('');f.windowEvents.beforeunload(event);assert.equal(warned,1);
});
test('Save & Leave waits for success and prevents a second submission',async()=>{
  const f=fixture();f.render('scan');f.edit('PART-1');let saves=0;
  f.nav.registerSave('masterEntryForm',()=>{saves++;return f.nav.trackRequest('/api/scans/process',{method:'POST'},tick(60).then(()=>({success:true})));});
  f.history.go(-1);await tick(25);const pending=f.choose('save');await f.choose('save');
  assert.equal(f.rendered.at(-1),'scan');await pending;await tick(20);
  assert.equal(saves,1);assert.equal(f.rendered.at(-1),'dashboard');assert.equal(f.nav.hasUnsaved(),false);
});
test('failed save preserves the form and current route',async()=>{
  const f=fixture();f.render('scan');f.edit('PART-1');
  f.nav.registerSave('masterEntryForm',()=>{f.field.value='';return f.nav.trackRequest('/api/scans/process',{method:'POST'},Promise.reject(Error('Stock unavailable')));});
  f.history.go(-1);await tick(25);await f.choose('save');
  assert.equal(f.field.value,'PART-1');assert.equal(f.rendered.at(-1),'scan');assert.match(f.error.textContent,/Stock unavailable/);assert.equal(f.nav.hasUnsaved(),true);
});
test('navigation and HTTP error paths never invoke the explicit logout API',()=>{
  const nav=fs.readFileSync('public/js/navigation-guard.js','utf8');assert.doesNotMatch(nav,/auth\/logout|removeItem|clearSession/);
  const ui=fs.readFileSync('public/ui.js','utf8');assert.doesNotMatch(ui,/response\.status === 401\) logout/);
  const login=fs.readFileSync('public/js/app.js','utf8');const flags=login.slice(login.indexOf("if (params.get('logout')"),login.indexOf('const license = await refreshLicenseStatus',login.indexOf("if (params.get('logout')")));
  assert.doesNotMatch(flags,/clearSession\(/);
});

test('an older cached navigation helper cannot abort dashboard startup',()=>{
  const ui=fs.readFileSync('public/ui.js','utf8');
  const registration=ui.split('\n').find(line=>line.includes('registerPending'));
  assert.doesNotThrow(()=>vm.runInNewContext(registration,{window:{DAKSH_NAV:{}},$:()=>({}),state:{barcodeAutoSaving:false,barcodeCaptureQueue:[]}}));
});

test('navigation runtime assets are never marked immutable by the server',()=>{
  const source=fs.readFileSync('server.js','utf8');
  const start=source.indexOf('function setStaticAssetHeaders(');
  const end=source.indexOf('function scheduleDatabaseInitialization(',start);
  let noStore=false;
  const context={path:require('node:path'),setNoStoreHeaders:()=>{noStore=true;},STATIC_CACHEABLE_EXTENSIONS:new Set(['.js'])};
  vm.runInNewContext(source.slice(start,end),context);
  for(const name of ['navigation-guard.js','ui.js','app.js','scan.js','runtime.js','sw.js']) {
    noStore=false;const headers={};context.setStaticAssetHeaders({setHeader:(key,value)=>headers[key]=value},`public/js/${name}`);
    assert.equal(noStore,true,`${name} must bypass immutable caching`);
    assert.equal(headers['Cache-Control'],undefined);
  }
});

test('bin-label autosave does not trigger unsaved navigation or refresh dialogs', () => {
 const f=fixture();f.form.id='binLabelForm';f.form.dataset.unsavedGuard='off';f.edit('A24');
 assert.equal(f.nav.hasUnsaved(),false);let warned=false;
 f.windowEvents.beforeunload({preventDefault(){warned=true;}});assert.equal(warned,false);
 assert.equal(f.nav.guardView('reports',()=>{}),false);
 const html=fs.readFileSync('public/Daksh.html','utf8');
 assert.match(html,/<form data-unsaved-guard="off" id="binLabelForm"/);
});
