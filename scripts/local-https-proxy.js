/*
 * Browser camera access needs a secure context. This proxy provides HTTPS for
 * the permanent local server while preserving the existing HTTP API for the Android
 * scanner APK. Its certificate is signed by a persistent local root CA.
 */
const childProcess = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
require('dotenv').config({ quiet: true });

const backendPort = Number(process.env.DAKSH_HTTP_PORT || process.env.PORT || 3302);
const httpsPort = Number(process.env.DAKSH_HTTPS_PORT || 3444);
const host = process.env.DAKSH_HTTPS_HOST || '0.0.0.0';
const dataRoot = process.env.DAKSH_HTTPS_DATA_ROOT || path.join(__dirname, '..', '.local-https');
const certificateScript = path.join(__dirname, 'ensure-local-https-certificate.ps1');
const certificateFiles = ['certificate.json', 'daksh-local-root-ca.cer', 'daksh-local-server.pfx', 'daksh-local-server-password.txt'];

function lanIps() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((item) => item && item.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.'))
    .map((item) => item.address)
    .filter((address, index, values) => values.indexOf(address) === index)
    .sort();
}

function certificateOptions() {
  const pfx = path.join(dataRoot, 'daksh-local-server.pfx');
  const password = path.join(dataRoot, 'daksh-local-server-password.txt');
  return { pfx: fs.readFileSync(pfx), passphrase: fs.readFileSync(password, 'utf8').trim(), minVersion: 'TLSv1.2' };
}

function createOrRefreshCertificate(ips) {
  const arguments_ = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', certificateScript,
    '-DataRoot', dataRoot, '-IpAddresses', ...ips];
  let result = childProcess.spawnSync('pwsh.exe', arguments_, { encoding: 'utf8', windowsHide: true });
  if (result.error?.code === 'ENOENT' || result.error?.code === 'EACCES') {
    result = childProcess.spawnSync('powershell.exe', arguments_, { encoding: 'utf8', windowsHide: true });
  }
  if (result.status !== 0) throw new Error((result.error?.message || result.stderr || result.stdout || 'Certificate generation failed').trim());
}

function certificateIsCurrent(ips) {
  try {
    const metadata = JSON.parse(fs.readFileSync(path.join(dataRoot, 'certificate.json'), 'utf8'));
    const createdAt = Date.parse(metadata.generatedAt);
    const storedIps = [...metadata.ips].sort();
    return certificateFiles.every((file) => fs.existsSync(path.join(dataRoot, file)))
      && Number.isFinite(createdAt) && Date.now() - createdAt < 365 * 24 * 60 * 60 * 1000
      && /^[a-f0-9]{64}$/i.test(String(metadata.leafSha256 || ''))
      && storedIps.length === ips.length && storedIps.every((ip, index) => ip === ips[index]);
  } catch {
    return false;
  }
}

function proxyRequest(request, response) {
  const upstream = http.request({
    host: '127.0.0.1', port: backendPort, method: request.method, path: request.url,
    headers: { ...request.headers, 'x-forwarded-proto': 'https', 'x-forwarded-host': request.headers.host }
  }, (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
    upstreamResponse.pipe(response);
  });
  upstream.on('error', () => {
    if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Daksh server is not running. Start START_DAKSH.bat again.');
  });
  request.pipe(upstream);
}

function proxyUpgrade(request, socket, head) {
  const upstream = net.connect(backendPort, '127.0.0.1', () => {
    const headers = Object.entries(request.headers).map(([key, value]) => `${key}: ${value}`).join('\r\n');
    upstream.write(`${request.method} ${request.url} HTTP/${request.httpVersion}\r\n${headers}\r\n\r\n`);
    if (head?.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
}

let signature = '';
const initialIps = lanIps();
if (!initialIps.length) throw new Error('Connect this PC to Wi-Fi or a hotspot before starting local HTTPS.');
if (!certificateIsCurrent(initialIps)) {
  try {
    createOrRefreshCertificate(initialIps);
  } catch (error) {
    if (!certificateFiles.every((file) => fs.existsSync(path.join(dataRoot, file)))) throw error;
    console.warn(`Using the existing localhost certificate; LAN certificate refresh failed: ${error.message}`);
  }
}
signature = certificateIsCurrent(initialIps) ? initialIps.join(',') : '';
const server = https.createServer(certificateOptions(), proxyRequest);
server.on('upgrade', proxyUpgrade);
server.listen(httpsPort, host, () => console.log(`Daksh HTTPS application: https://<PC-LAN-IP>:${httpsPort}/dashboard`));

setInterval(() => {
  const ips = lanIps();
  const nextSignature = ips.join(',');
  if (!nextSignature || nextSignature === signature) return;
  try {
    createOrRefreshCertificate(ips);
    server.setSecureContext(certificateOptions());
    signature = nextSignature;
    console.log(`Daksh HTTPS certificate refreshed for ${nextSignature}`);
  } catch (error) {
    console.error(`Could not refresh Daksh HTTPS certificate: ${error.message}`);
  }
}, 10000).unref();
