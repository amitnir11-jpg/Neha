const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const QRPairService = require('../services/QRPairService');
const ScannerSession = require('../models/ScannerSession');

test('pairing QR makes a configured HTTPS remote endpoint primary', () => {
  const service = fs.readFileSync('services/QRPairService.js', 'utf8');
  assert.match(service, /const pairingUrl = info\.remoteUrl \|\| info\.serverUrl/);
  assert.match(service, /serverUrl: pairingUrl/);
  assert.match(service, /localServerUrl: info\.serverUrl/);
  assert.match(service, /remoteReady: Boolean\(info\.remoteUrl\)/);
  assert.match(service, /accessMode: info\.remoteUrl \? 'REMOTE_HTTPS' : 'LOCAL_WIFI_ONLY'/);
});

test('generated QR carries a compact usable remote and local pairing', async () => {
  const priorUrl = process.env.DAKSH_REMOTE_ACCESS_URL;
  const priorCreate = ScannerSession.create;
  process.env.DAKSH_REMOTE_ACCESS_URL = 'https://daksh.example.test';
  ScannerSession.create = async () => ({});
  try {
    const result = await new QRPairService({ portProvider: () => 3302 }).createPairing();
    const decoded = JSON.parse(result.value);
    assert.equal(decoded.type, 'daksh-pairing');
    assert.equal(decoded.serverUrl, 'https://daksh.example.test');
    assert.equal(decoded.remoteUrl, 'https://daksh.example.test');
    assert.ok(decoded.lanUrl.startsWith('http://'));
    assert.ok(decoded.authToken);
    assert.ok(result.value.length < JSON.stringify(result.pairing).length);
    assert.match(result.dataUrl, /^data:image\/png;base64,/);
  } finally {
    ScannerSession.create = priorCreate;
    if (priorUrl === undefined) delete process.env.DAKSH_REMOTE_ACCESS_URL;
    else process.env.DAKSH_REMOTE_ACCESS_URL = priorUrl;
  }
});

test('Android pairing QR scanner saves complete pairing details and guides invalid scans', () => {
  const qrScreen = fs.readFileSync('mobile_scanner_app/lib/screens/server_qr_screen.dart', 'utf8');
  const login = fs.readFileSync('mobile_scanner_app/lib/screens/login_screen.dart', 'utf8');
  assert.match(qrScreen, /detectionTimeoutMs: 500/);
  assert.match(qrScreen, /formats: const <BarcodeFormat>\[\]/);
  assert.match(qrScreen, /server-address barcode/);
  assert.match(qrScreen, /await SettingsStore\(\)\.savePairingPayload\(pairing\)/);
  assert.match(qrScreen, /await _controller\.stop\(\)/);
  assert.match(qrScreen, /toggleTorch\(\)/);
  assert.match(login, /Secure remote server saved from QR/);
  assert.match(login, /This QR is WiFi-only/);
});
