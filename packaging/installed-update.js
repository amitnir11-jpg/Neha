const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

function newerVersion(next, current) {
  if (!/^\d+\.\d+\.\d+$/.test(next) || !/^\d+\.\d+\.\d+$/.test(current)) return false;
  const a = next.split('.').map(Number), b = current.split('.').map(Number);
  for (let index = 0; index < 3; index++) { if (a[index] !== b[index]) return a[index] > b[index]; }
  return false;
}
function validManifest(manifest, feedUrl, current) {
  const feed = new URL(feedUrl), download = new URL(manifest.url);
  if (feed.protocol !== 'https:' || download.protocol !== 'https:' || download.origin !== feed.origin
    || feed.username || feed.password || download.username || download.password
    || !/^[a-f0-9]{64}$/i.test(manifest.sha256 || '') || !newerVersion(manifest.version, current)) {
    throw new Error('Update feed must provide a newer version and SHA256-verified installer on its HTTPS origin.');
  }
  return { version: manifest.version, url: download.href, sha256: manifest.sha256.toLowerCase() };
}
async function fileHash(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
function backendListening(port) {
  return new Promise(resolve => {
    const socket = net.connect({host:'127.0.0.1',port});
    let completed=false;
    const done=value=>{if(completed)return;completed=true;socket.destroy();resolve(value);};
    socket.once('connect',()=>done(true));
    socket.once('error',error=>done(error.code !== 'ECONNREFUSED'));
    socket.setTimeout(1500,()=>done(true));
  });
}
async function applyPendingUpdate(dataRoot, current, port) {
  const folder = path.join(dataRoot,'updates'), metadata = path.join(folder,'pending.json');
  if (!fs.existsSync(metadata) || await backendListening(port)) return false;
  const pending = JSON.parse(fs.readFileSync(metadata,'utf8'));
  if (!newerVersion(pending.version,current)) return false;
  const config = JSON.parse(fs.readFileSync(path.join(dataRoot,'updates.json'),'utf8'));
  if (!config.enabled || config.feedUrl !== pending.feedUrl) return false;
  const manifest = validManifest(pending,pending.feedUrl,current);
  const installer = path.join(folder,'pending-setup.exe');
  if (await fileHash(installer) !== manifest.sha256) throw new Error('Pending update hash verification failed.');
  const child = spawn(installer,['--silent','--background'],{detached:true,windowsHide:true,stdio:'ignore'});
  await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
  child.unref();
  return true;
}
async function checkForUpdates(dataRoot, current, request = fetch) {
  const configFile = path.join(dataRoot,'updates.json');
  if (!fs.existsSync(configFile)) fs.writeFileSync(configFile,JSON.stringify({enabled:true,feedUrl:'',checkIntervalHours:24},null,2),{flag:'wx'});
  const config = JSON.parse(fs.readFileSync(configFile,'utf8'));
  if (!config.enabled || !config.feedUrl) return {configured:false};
  if (new URL(config.feedUrl).protocol !== 'https:') throw new Error('The update feed must use HTTPS.');
  const folder = path.join(dataRoot,'updates');
  fs.mkdirSync(folder,{recursive:true});
  const lockFile = path.join(folder,'download.lock');
  if (fs.existsSync(lockFile) && Date.now()-fs.statSync(lockFile).mtimeMs>3600000) fs.unlinkSync(lockFile);
  let lock;
  try { lock = fs.openSync(lockFile,'wx'); } catch(error) {if(error.code==='EEXIST')return {busy:true};throw error;}
  try {
    const stateFile = path.join(folder,'last-check.json');
    const last = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile,'utf8')) : {};
    if (last.feedUrl===config.feedUrl && Date.now()-Number(last.at)<Math.max(1,Number(config.checkIntervalHours)||24)*3600000) return {throttled:true};
    const response = await request(config.feedUrl,{redirect:'error',signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error('Update feed is unavailable.');
    const chunks=[];let size=0;
    for await (const chunk of response.body) {size+=chunk.length;if(size>65536)throw new Error('Update manifest exceeds size limit.');chunks.push(Buffer.from(chunk));}
    const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!/^\d+\.\d+\.\d+$/.test(manifest.version || '')) throw new Error('Invalid update version.');
    if (!newerVersion(manifest.version,current)) {fs.writeFileSync(stateFile,JSON.stringify({at:Date.now(),feedUrl:config.feedUrl}));return {upToDate:true};}
    const release = validManifest(manifest,config.feedUrl,current);
    const download = await request(release.url,{redirect:'error',signal:AbortSignal.timeout(900000)});
    if (!download.ok) throw new Error('Update installer download failed.');
    const temporary = path.join(folder,'download.part');
    const hash=crypto.createHash('sha256');size=0;
    const verify=new Transform({transform(chunk,encoding,callback){size+=chunk.length;if(size>512*1024*1024)return callback(new Error('Installer exceeds size limit.'));hash.update(chunk);callback(null,chunk);}});
    try {
      await pipeline(download.body,verify,fs.createWriteStream(temporary));
      if(hash.digest('hex')!==release.sha256) throw new Error('Downloaded update hash verification failed.');
      fs.renameSync(temporary,path.join(folder,'pending-setup.exe'));
      const pending=path.join(folder,'pending.json.tmp');
      fs.writeFileSync(pending,JSON.stringify({...release,feedUrl:config.feedUrl}));
      fs.renameSync(pending,path.join(folder,'pending.json'));
      fs.writeFileSync(stateFile,JSON.stringify({at:Date.now(),feedUrl:config.feedUrl}));
      return {staged:true,version:release.version};
    } finally {if(fs.existsSync(temporary))fs.unlinkSync(temporary);}
  } finally {fs.closeSync(lock);fs.unlinkSync(lockFile);}
}
if(require.main===module){
  const dataRoot=process.env.PERFECT_DAKSH_DATA_ROOT;
  if(dataRoot)checkForUpdates(dataRoot,require('../version.json').version)
    .then(result=>console.log(JSON.stringify(result)))
    .catch(error=>console.error('Update deferred: '+error.message));
}
module.exports={newerVersion,validManifest,fileHash,backendListening,applyPendingUpdate,checkForUpdates};
