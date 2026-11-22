const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const net = require('node:net');
const { desktopArguments, openApplication } = require('../packaging/desktop-window');
const { newerVersion, validManifest, checkForUpdates, applyPendingUpdate, backendListening } = require('../packaging/installed-update');

test('desktop icon opens the same local HTTPS app in a regular browser tab', () => {
  const args=desktopArguments('https://127.0.0.1:3444/','C:\\Daksh Data');
  assert.deepEqual(args,['--new-tab','https://127.0.0.1:3444/']);
  assert.ok(!args.some(arg=>arg.startsWith('--app=') || arg.startsWith('--user-data-dir=')));
  assert.throws(()=>desktopArguments('https://other-host.test','C:\\Daksh Data'));
  assert.throws(()=>desktopArguments('http://127.0.0.1:3444','C:\\Daksh Data'));
  assert.doesNotThrow(()=>openApplication('https://127.0.0.1:3444/','unused','background'));
});

test('update versions and transport reject downgrade, malformed hash, and foreign hosts', () => {
  const manifest={version:'2.0.69',url:'https://updates.example.test/setup.exe',sha256:'a'.repeat(64)};
  assert.equal(newerVersion('2.0.100','2.0.99'),true);
  assert.equal(newerVersion('2.0.69','2.0.69'),false);
  assert.equal(newerVersion('2.0.68','2.0.69'),false);
  assert.equal(newerVersion('banana','2.0.69'),false);
  assert.equal(validManifest(manifest,'https://updates.example.test/latest.json','2.0.68').version,'2.0.69');
  for(const invalid of [{...manifest,url:'http://updates.example.test/setup.exe'},{...manifest,url:'https://other.test/setup.exe'},{...manifest,sha256:'bad'},{...manifest,version:'2.0.67'}]) {
    assert.throws(()=>validManifest(invalid,'https://updates.example.test/latest.json','2.0.68'));
  }
});

function testFolder(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'daksh-launch-test-'));
  t.after(()=>{
    const resolved=path.resolve(root), boundary=path.resolve(os.tmpdir())+path.sep;
    assert.ok(resolved.startsWith(boundary)&&path.basename(resolved).startsWith('daksh-launch-test-'));
    fs.rmSync(resolved,{recursive:true,force:true});
  });
  return root;
}

test('missing update hosting keeps the installed app usable without contacting a server', async t => {
  const root=testFolder(t);
  const result=await checkForUpdates(root,'2.0.68',()=>{throw new Error('must not contact network');});
  assert.equal(result.configured,false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'updates.json'))).feedUrl,'');
});

test('automatic update stages verified bytes and never installs during download', async t => {
  const root=testFolder(t), feed='https://updates.example.test/latest.json';
  fs.writeFileSync(path.join(root,'updates.json'),JSON.stringify({enabled:true,feedUrl:feed}));
  const bytes=Buffer.from('test installer bytes');
  const manifest={version:'2.0.69',url:'https://updates.example.test/setup.exe',sha256:crypto.createHash('sha256').update(bytes).digest('hex')};
  const request=async(url,options)=>{assert.equal(options.redirect,'error');return url===feed?Response.json(manifest):new Response(bytes);};
  assert.equal((await checkForUpdates(root,'2.0.68',request)).staged,true);
  assert.deepEqual(fs.readFileSync(path.join(root,'updates','pending-setup.exe')),bytes);
  assert.equal((await checkForUpdates(root,'2.0.68',()=>{throw new Error('throttled');})).throttled,true);
  // Once installed, the same pending release must never be executed again.
  assert.equal(await applyPendingUpdate(root,'2.0.69',65534),false);
});

test('corrupt download cannot replace an existing staged update', async t => {
  const root=testFolder(t),feed='https://updates.example.test/latest.json';
  fs.writeFileSync(path.join(root,'updates.json'),JSON.stringify({enabled:true,feedUrl:feed}));
  const manifest={version:'2.0.69',url:'https://updates.example.test/setup.exe',sha256:'a'.repeat(64)};
  fs.mkdirSync(path.join(root,'updates'));
  const installer=path.join(root,'updates','pending-setup.exe');
  fs.writeFileSync(installer,'previous verified update');
  await assert.rejects(checkForUpdates(root,'2.0.68',async url=>url===feed?Response.json(manifest):new Response('corrupt')),/hash verification/);
  assert.equal(fs.readFileSync(installer,'utf8'),'previous verified update');
});

test('update application is deferred while the backend port is listening', async t => {
  const root=testFolder(t), server=net.createServer(socket=>socket.end());
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const folder=path.join(root,'updates');fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder,'pending.json'),'{}');
  assert.equal(await backendListening(server.address().port),true);
  assert.equal(await applyPendingUpdate(root,'2.0.68',server.address().port),false);
});
