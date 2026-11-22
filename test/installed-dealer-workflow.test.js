const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../public/ui.js'), 'utf8');
function fragment(start, end) {
  const at = source.indexOf(start), until = source.indexOf(end, at);
  assert.ok(at >= 0 && until > at);
  return source.slice(at, until);
}
const optionsSource = fragment('  function dealerOptionsForControl(', '  async function loadDealers(');

test('admin retains login dealer selection before first refresh and uses the latest dealer list afterward', () => {
  const state = {dealers:[],assignedDealers:[{dealerCode:'OLD'}],dealersLoadedAt:0};
  const context = vm.createContext({state,isAdminUser:()=>true,isTestDealer:()=>false});
  vm.runInContext(fragment('  function availableActiveDealers()', '  function setActiveDealerId('), context);
  assert.equal(context.availableActiveDealers()[0].dealerCode,'OLD');
  state.dealers=[{dealerCode:'NEW'}];
  assert.equal(context.availableActiveDealers()[0].dealerCode,'NEW');
  state.dealers=[];state.dealersLoadedAt=1;
  assert.equal(context.availableActiveDealers().length,0);
});

test('new dealers can be selected for admin setup while scan selectors require an active audit', () => {
  let admin = true;
  const context = vm.createContext({ isAdminUser: () => admin, isTestDealer: () => false,
    normalizeAuditWorkflowStatus: value => value.toUpperCase() });
  vm.runInContext(optionsSource, context);
  const dealers = [{dealerCode:'NEW',auditStatus:'NONE'}, {dealerCode:'RUNNING',auditStatus:'ACTIVE'}, {dealerCode:'DISABLED',active:false}];
  const codes = id => Array.from(context.dealerOptionsForControl({ id }, dealers), row => row.dealerCode);
  assert.deepEqual(codes('dashboardDealerSelect'), ['NEW','RUNNING']);
  assert.deepEqual(codes('scanDealer'), ['RUNNING']);
  admin = false;
  assert.deepEqual(codes('dashboardDealerSelect'), ['RUNNING']);
});

test('save refresh waits for an older read then fetches and retains the newly created dealer', async () => {
  const pending = [];
  const state = {dealers:[],assignedDealers:[{dealerCode:'OLD'}],dealersLoadPromise:null};
  const context = vm.createContext({ state, isAdminUser:()=>true, isTestDealer:()=>false,
    api:()=>new Promise(resolve=>pending.push(resolve)), storageSet(){},
    ensureActiveDealerSelection(){}, $$:()=>[], $:()=>null,
    renderActiveDealerSwitch(){},renderDealerAccessOptions(){},updateActiveAuditUi(){},
    renderDealerMaster(){},syncReportDealerAfterDealerRefresh(){},cleanDealerCode:value=>value,
    activeDealerId:()=>'',escapeHtml:value=>value,formatDealerDisplay:dealer=>dealer.dealerCode });
  vm.runInContext(optionsSource + fragment('  async function loadDealers(', '  function fillSelectOptions('), context);
  const first = context.loadDealers();
  const forced = context.loadDealers({force:true});
  pending.shift()({dealers:[{dealerCode:'OLD'}]});
  await first;
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(pending.length, 1, 'forced refresh must read again after the old request');
  pending.shift()({dealers:[{dealerCode:'OLD'}, {dealerCode:'NEW'}]});
  await forced;
  assert.deepEqual(Array.from(state.assignedDealers, row=>row.dealerCode), ['OLD','NEW']);
});

test('starting an audit selects its dealer before reloading the dashboard', async () => {
  const state = {reportCache:new Map()};
  const calls = [];
  const context = vm.createContext({state, cleanDealerCode:v=>v,dealerByCode:()=>({dealerCode:'NEW',dealerName:'New'}),
    formatDealerDisplay:()=> 'New', window:{prompt:()=> 'First audit'},
    api:async()=>({activeAudit:{auditId:'AUD-NEW',dealerCode:'NEW'}}),
    setActiveDealerId:code=>calls.push(code),setDealerSelectValue(){},$:()=>null,
    loadDealers:async()=>{},loadActiveAudit:async()=>{},loadDashboard:async()=>{},toast(){} });
  vm.runInContext(fragment('  async function startNewAuditForDealer(', '  async function handleAuditComplete('), context);
  await context.startNewAuditForDealer('NEW');
  assert.deepEqual(calls,['NEW']);
  assert.equal(state.activeAudit.auditId,'AUD-NEW');
});
