const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');
const { create } = require('../public/js/bin-label-autosave');

function backend() {
  const records = new Map();
  const context = { module: { exports: {} }, Number, String, Object, Set,
    require: name => name === '../models/Setting' ? {
      findOne: filter => ({ lean: async () => records.get(filter.key) }),
      findOneAndUpdate: async (filter, update) => records.set(filter.key, structuredClone(update.$set))
    } : { withDatabaseTransaction: work => work({ $executeRawUnsafe: async () => {} }) }
  };
  vm.runInNewContext(fs.readFileSync('services/BinLabelPreferenceService.js','utf8'), context);
  return { service: context.module.exports, records };
}
test('print preferences persist per user and dealer; delayed requests cannot undo latest edits', async () => {
  const { service, records } = backend();
  const input = { writer: 'browser-session-123', sequence: 2, settings: { labelWidthMm: 90, boldText: false }, selectedBins: [' a24 ', 'A24'], selectedPartKeys: ['A24::PART123'] };
  await service.save('user1','25225', input);
  await service.save('user1','25225', { ...input, sequence: 1, settings: { labelWidthMm: 50 } });
  const saved = await service.read('user1','25225');
  assert.equal(saved.settings.labelWidthMm,90);
  assert.equal(saved.settings.boldText,false);
  assert.deepEqual(Array.from(saved.selectedBins),['A24']);
  assert.equal(await service.read('user2','25225'),null);
  assert.equal(await service.read('user1','OTHER'),null);
  assert.equal(records.size,1);
});
test('backend accepts bounded print preferences only', async () => {
  const { service } = backend();
  const p = service.normalizePreferences({ settings: { copies: 100000, labelWidthMm: Infinity, printArea: 'script', dealerCode: 'OTHER' }, selectedBins: ['A24','BAD\nBIN'], active: true });
  assert.equal(p.settings.copies,1); assert.equal(p.settings.labelWidthMm,70); assert.equal(p.settings.printArea,'full');
  assert.deepEqual(Array.from(p.selectedBins),['A24']); assert.equal(p.active,undefined);
  await assert.rejects(service.save('user','25225',{writer:'__proto__',sequence:1}),/revision/);
  await assert.rejects(service.read('user','ALL'),/Select a dealer/);
});
test('background save coalesces edits and flushes latest preferences on page exit', async () => {
  const writes=[];
  const saver=create({write:async (dealer,value)=>writes.push({dealer,value}),delay:10000});
  saver.queue('25225',{settings:{copies:1}}); saver.queue('25225',{settings:{copies:3}});
  saver.queue('OTHER',{settings:{copies:2}});
  await saver.flushAll();
  assert.equal(writes.length,2);assert.equal(writes[0].value.settings.copies,3);assert.equal(writes[1].dealer,'OTHER');
  assert.ok(writes[0].value.sequence<writes[1].value.sequence);
});
test('failed autosave keeps the newest draft for retry', async () => {
  let fail=true; const writes=[];
  const saver=create({write:async (dealer,value)=>{if(fail)throw Error('offline');writes.push(value);},delay:10000});
  saver.queue('25225',{settings:{copies:1}});await saver.flushAll();
  saver.queue('25225',{settings:{copies:4}});fail=false;await saver.flushAll();
  assert.equal(writes.length,1);assert.equal(writes[0].settings.copies,4);
});
