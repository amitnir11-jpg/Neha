const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function browserCandidates(env = process.env) {
  return [
    path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
  ];
}
function desktopArguments(url, dataRoot) {
  const address = new URL(url);
  if (!['127.0.0.1', 'localhost'].includes(address.hostname) || address.protocol !== 'https:') {
    throw new Error('Desktop window must use the local HTTPS application.');
  }
  return ['--new-tab', address.href];
}
function openApplication(url, dataRoot, mode = 'browser') {
  if (mode === 'background') return;
  const executable = browserCandidates().find(candidate => fs.existsSync(candidate));
  if (!executable) throw new Error('Install Microsoft Edge or Google Chrome to open Perfect Daksh.');
  const args = desktopArguments(url, dataRoot);
  const child = spawn(executable, args, { detached: true, windowsHide: false, stdio: 'ignore' });
  child.on('error', error => fs.appendFileSync(path.join(dataRoot, 'startup.log'), `Browser launch failed: ${error.message}\n`));
  child.unref();
}
module.exports = { browserCandidates, desktopArguments, openApplication };
