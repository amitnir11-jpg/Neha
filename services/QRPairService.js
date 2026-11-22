const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const ScannerSession = require('../models/ScannerSession');
const { serverInfo } = require('../utils/network');
const { getConnectionConfig } = require('./ConnectionConfig');

function clean(value) {
  return String(value || '').trim();
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function encodePayload(payload) {
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function localCertificateSha256(config = {}) {
  try {
    const dataRoot = process.env.DAKSH_HTTPS_DATA_ROOT || path.join(config.dataRoot || '', 'https');
    const metadata = JSON.parse(fs.readFileSync(path.join(dataRoot, 'certificate.json'), 'utf8'));
    const fingerprint = clean(metadata.leafSha256).toLowerCase();
    return /^[a-f0-9]{64}$/.test(fingerprint) ? fingerprint : '';
  } catch (_) {
    return '';
  }
}

class QRPairService {
  constructor({ portProvider, identityService } = {}) {
    this.portProvider = portProvider || (() => process.env.PORT || 3001);
    this.identityService = identityService;
  }

  async createPairing({ user = {}, activeAudit = null, req = null, ttlMinutes = 30, deviceId = '' } = {}) {
    const port = this.portProvider();
    const info = serverInfo(
      port,
      req && req.socket ? req.socket.remoteAddress : '',
      req && req.protocol ? req.protocol : '',
      req && typeof req.get === 'function' ? req.get('x-forwarded-host') || req.get('host') || '' : ''
    );
    const config = getConnectionConfig(port);
    const localTlsCertificateSha256 = localCertificateSha256(config);
    const identity = this.identityService ? this.identityService.get(port) : {};
    // Older scanner builds read `serverUrl` only. Make a configured public
    // HTTPS gateway the primary pairing address, while retaining the LAN URL
    // for current clients to use automatically on Wi-Fi.
    const pairingUrl = info.remoteUrl || info.serverUrl;
    const sessionId = crypto.randomUUID();
    const token = crypto.randomBytes(32).toString('base64url');
    const configuredTtl = Number(process.env.DAKSH_PAIRING_TTL_MINUTES || ttlMinutes || 15);
    const safeTtl = Number.isFinite(configuredTtl) ? Math.min(60, Math.max(1, configuredTtl)) : 15;
    const expiresAt = new Date(Date.now() + safeTtl * 60 * 1000);
    const audit = activeAudit || {};
    const pairing = {
      type: 'daksh-pairing',
      app: 'daksh-inventory-v2',
      mode: 'scanner-pairing',
      serverId: identity.serverId || '',
      hostname: identity.hostname || config.hostname,
      serverIp: info.ip,
      lanIp: info.lanIp,
      port: info.port,
      serverUrl: pairingUrl,
      localServerUrl: info.serverUrl,
      remoteUrl: info.remoteUrl,
      mdnsUrl: info.mdnsUrl,
      lanUrl: info.lanUrl,
      localTlsCertificateSha256,
      mobileWebUrl: `${pairingUrl}/mobile-web`,
      mobileScannerUrl: `${pairingUrl}/mobile-web`,
      legacyMobileScannerUrl: `${pairingUrl}/mobile-scanner`,
      healthUrl: `${pairingUrl}/api/health`,
      connectUrl: `${pairingUrl}/api/mobile/connect`,
      syncUrl: `${pairingUrl}/api/mobile/sync`,
      socketUrl: pairingUrl,
      remoteReady: Boolean(info.remoteUrl),
      accessMode: info.remoteUrl ? 'REMOTE_HTTPS' : 'LOCAL_WIFI_ONLY',
      authToken: token,
      deviceId: clean(deviceId) || `PAIR-${Date.now()}`,
      sessionId,
      dealerCode: clean(audit.dealerCode).toUpperCase(),
      dealerName: clean(audit.dealerName),
      auditId: clean(audit.auditId || audit._id),
      userId: clean(user.id || user._id || user.username),
      userName: clean(user.name || user.username),
      issuedAt: new Date().toISOString(),
      expiresAt: expiresAt.toISOString(),
      heartbeatSeconds: 10,
      reconnect: true
    };
    await ScannerSession.create({
      sessionId,
      deviceId: pairing.deviceId,
      deviceName: 'Unpaired Scanner',
      deviceType: 'unknown',
      connectionMethod: 'qr_pair',
      tokenHash: tokenHash(token),
      tokenPreview: token.slice(0, 8),
      serverUrl: pairingUrl,
      ipAddress: req && req.socket ? String(req.socket.remoteAddress || '').replace('::ffff:', '') : '',
      userId: pairing.userId,
      userName: pairing.userName,
      dealerCode: pairing.dealerCode,
      auditId: pairing.auditId,
      status: 'pairing',
      expiresAt,
      capabilities: ['socket.io', 'rest-sync', 'offline-queue', 'auto-reconnect']
    });
    // Keep the camera QR small enough to decode from a normal PC display.
    // The API response still contains the full pairing object for management.
    const value = JSON.stringify({
      type: pairing.type,
      serverUrl: pairing.serverUrl,
      lanUrl: pairing.lanUrl,
      localTlsCertificateSha256: pairing.localTlsCertificateSha256,
      remoteUrl: pairing.remoteUrl,
      serverId: pairing.serverId,
      authToken: pairing.authToken,
      sessionId: pairing.sessionId,
      deviceId: pairing.deviceId,
      dealerCode: pairing.dealerCode,
      auditId: pairing.auditId,
      expiresAt: pairing.expiresAt
    });
    const dataUrl = await QRCode.toDataURL(value, { margin: 3, width: 560 });
    return { pairing, value, dataUrl, sessionId, expiresAt };
  }

  async verifyToken(token) {
    const session = await ScannerSession.findOne({
      tokenHash: tokenHash(token),
      status: { $in: ['pairing', 'active'] },
      expiresAt: { $gt: new Date() }
    });
    return session;
  }
}

module.exports = QRPairService;
