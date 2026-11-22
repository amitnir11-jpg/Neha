const os = require('os');
const { connectionMode } = require('../services/ConnectionConfig');

function cleanIpv4(ip) {
  const text = String(ip || '').trim().replace(/^::ffff:/, '');
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(text) ? text : '';
}

function ipv4ToNumber(ip) {
  const clean = cleanIpv4(ip);
  if (!clean) return null;
  return clean.split('.').reduce((total, part) => {
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return NaN;
    return (total << 8) + value;
  }, 0) >>> 0;
}

function isPreferredLanIp(ip) {
  if (/^192\.168\./.test(ip)) return true;
  if (/^10\./.test(ip)) return true;
  const match = ip.match(/^172\.(\d+)\./);
  return Boolean(match && Number(match[1]) >= 16 && Number(match[1]) <= 31);
}

function isPrivateLanIp(ip) {
  return Boolean(cleanIpv4(ip) && isPreferredLanIp(ip));
}

function interfaceNameScore(name = '') {
  const text = String(name || '').toLowerCase();
  if (/(wi[- ]?fi|wlan|wireless)/.test(text)) return 40;
  if (/(ethernet|lan|local area connection)/.test(text)) return 30;
  if (/(bluetooth)/.test(text)) return -20;
  if (/(vpn|virtual|tunnel|hyper-v|veth|loopback|pseudo)/.test(text)) return -50;
  return 0;
}

function ipRangeScore(ip) {
  if (/^192\.168\./.test(ip)) return 300;
  if (/^10\./.test(ip)) return 200;
  const match = ip.match(/^172\.(\d+)\./);
  if (match && Number(match[1]) >= 16 && Number(match[1]) <= 31) return 100;
  return -100;
}

function lanCandidates() {
  const interfaces = os.networkInterfaces();
  const candidates = [];

  Object.entries(interfaces).forEach(([interfaceName, items = []]) => {
    items.forEach((item) => {
      if (item.family !== 'IPv4' || item.internal) return;
      const address = cleanIpv4(item.address);
      if (!address || address === '127.0.0.1' || address.startsWith('169.254.')) return;
      candidates.push({
        address,
        interfaceName,
        netmask: cleanIpv4(item.netmask),
        score: ipRangeScore(address) + interfaceNameScore(interfaceName)
      });
    });
  });

  return candidates;
}

function bestLanCandidate(candidates = []) {
  return candidates
    .slice()
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return left.address.localeCompare(right.address);
    })[0] || null;
}

function detectLanIp() {
  const best = bestLanCandidate(lanCandidates());
  return best ? best.address : '127.0.0.1';
}

function lanAddresses() {
  return Array.from(new Set(lanCandidates().map((candidate) => candidate.address)));
}

function detectLanIpForRemote(remoteIp) {
  const remote = ipv4ToNumber(remoteIp);
  if (remote === null || Number.isNaN(remote)) return detectLanIp();

  const matches = [];
  for (const candidate of lanCandidates()) {
    const local = ipv4ToNumber(candidate.address);
    const mask = ipv4ToNumber(candidate.netmask);
    if (local === null || mask === null || Number.isNaN(local) || Number.isNaN(mask)) continue;
    if ((local & mask) === (remote & mask)) matches.push(candidate);
  }

  const bestMatch = bestLanCandidate(matches);
  return bestMatch ? bestMatch.address : detectLanIp();
}

function isAssignedLanIp(ip) {
  const address = cleanIpv4(ip);
  if (!address) return false;
  return lanCandidates().some((candidate) => candidate.address === address);
}

function isLocalhostUrl(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return false;
  try {
    const url = new URL(text);
    return ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  } catch (error) {
    return /localhost|127\.0\.0\.1|\[::1\]/.test(text);
  }
}

function parseRequestHost(value = '') {
  const text = String(value || '').trim();
  if (!text) return { host: '', hostname: '' };
  try {
    const parsed = new URL(/^https?:\/\//i.test(text) ? text : `http://${text}`);
    return {
      host: parsed.host,
      hostname: parsed.hostname.toLowerCase()
    };
  } catch (error) {
    const host = text.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const hostname = host.replace(/^\[|\]$/g, '').split(':')[0].toLowerCase();
    return { host, hostname };
  }
}

function isLoopbackHost(value = '') {
  const { hostname } = parseRequestHost(value);
  return ['localhost', '127.0.0.1', '::1'].includes(hostname) || hostname.endsWith('.localhost');
}

function isPlaceholderPublicUrl(value = '') {
  const text = String(value || '').trim().toLowerCase();
  return !text || text.includes('your-app.up.railway.app') || text.includes('your-live-app-url');
}

// A local server can be made available outside the Wi-Fi through a separately
// managed HTTPS reverse proxy/tunnel. Do not treat an arbitrary LAN address as
// a remote endpoint: mobile data cannot route to it.
function configuredRemoteAccessUrl() {
  const value = String(process.env.DAKSH_REMOTE_ACCESS_URL || process.env.DAKSH_PUBLIC_REMOTE_URL || '').trim().replace(/\/+$/, '');
  if (!value || isPlaceholderPublicUrl(value)) return '';
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    if (url.protocol !== 'https:' || !url.hostname || url.hostname.endsWith('.local') || /^169\.254\./.test(url.hostname) || isLoopbackHost(url.host) || isPrivateLanIp(url.hostname)) return '';
    return url.toString().replace(/\/+$/, '');
  } catch (error) {
    return '';
  }
}

function inferRequestProtocol(requestProtocol = '', requestHost = '') {
  const explicit = String(requestProtocol || '').trim().toLowerCase();
  if (explicit === 'http' || explicit === 'https') return explicit;
  const { hostname } = parseRequestHost(requestHost);
  if (!hostname) return 'http';
  if (['localhost', '127.0.0.1', '::1'].includes(hostname) || hostname.endsWith('.localhost')) return 'http';
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return 'http';
  return 'https';
}

function publicBaseUrl(port, remoteIp = '', requestProtocol = '', requestHost = '') {
  const activePort = Number(port || process.env.PORT || 3000);
  if (connectionMode() === 'LOCAL') {
    const httpsPort = Number(process.env.DAKSH_HTTPS_PORT || 0);
    const useLocalHttps = String(process.env.DAKSH_LOCAL_HTTPS_ENABLED || '').trim().toLowerCase() === 'true' && httpsPort > 0 && httpsPort <= 65535;
    // The local HTTPS proxy is used by browser scanners. Its certificate is
    // regenerated for the current Wi-Fi/hotspot address, while its root CA is
    // installed on the phone only once.
    if (useLocalHttps) return `https://${detectLanIpForRemote(remoteIp)}:${httpsPort}`;
    const configuredLocalUrl = String(process.env.DAKSH_LOCAL_BASE_URL || '').trim().replace(/\/+$/, '');
    if (configuredLocalUrl && !isLocalhostUrl(configuredLocalUrl)) {
      return /^https?:\/\//i.test(configuredLocalUrl) ? configuredLocalUrl : `http://${configuredLocalUrl}`;
    }
    const hostname = String(process.env.DAKSH_MDNS_HOSTNAME || 'daksh.local').trim().toLowerCase() || 'daksh.local';
    return `http://${hostname}:${activePort}`;
  }

  const explicit = String(process.env.PUBLIC_BASE_URL || process.env.SERVER_URL || '').trim().replace(/\/+$/, '');
  if (explicit && !isPlaceholderPublicUrl(explicit) && !isLocalhostUrl(explicit)) {
    const explicitUrl = /^https?:\/\//i.test(explicit) ? explicit : `https://${explicit}`;
    const explicitHost = parseRequestHost(explicitUrl).hostname;
    if (!isPrivateLanIp(explicitHost) || isAssignedLanIp(explicitHost)) return explicitUrl;
  }

  const renderUrl = String(process.env.RENDER_EXTERNAL_URL || process.env.RENDER_EXTERNAL_HOSTNAME || '').trim().replace(/\/+$/, '');
  if (renderUrl) return /^https?:\/\//i.test(renderUrl) ? renderUrl : `https://${renderUrl}`;

  const railwayUrl = String(process.env.RAILWAY_STATIC_URL || '').trim().replace(/\/+$/, '');
  if (railwayUrl) return /^https?:\/\//i.test(railwayUrl) ? railwayUrl : `https://${railwayUrl}`;

  const railwayDomain = String(process.env.RAILWAY_PUBLIC_DOMAIN || '').trim().replace(/\/+$/, '');
  if (railwayDomain) return /^https?:\/\//i.test(railwayDomain) ? railwayDomain : `https://${railwayDomain}`;

  const requestHostInfo = parseRequestHost(requestHost);
  if (requestHostInfo.host && !isLoopbackHost(requestHostInfo.host) && !isPlaceholderPublicUrl(requestHostInfo.host)) {
    const protocol = inferRequestProtocol(requestProtocol, requestHostInfo.host);
    return `${protocol}://${requestHostInfo.host}`;
  }

  return `http://${detectLanIpForRemote(remoteIp)}:${activePort}`;
}

function serverInfo(port, remoteIp = '', requestProtocol = '', requestHost = '') {
  const activePort = Number(port || process.env.PORT || 3000);
  const serverUrl = publicBaseUrl(activePort, remoteIp, requestProtocol, requestHost);
  const parsed = new URL(serverUrl);
  const lanIp = detectLanIpForRemote(remoteIp);
  const isIpv4Host = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(parsed.hostname);
  const isCloud = connectionMode() === 'CLOUD';
  const ip = isIpv4Host ? parsed.hostname : isCloud ? parsed.hostname : lanIp;
  const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  const publicPort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  const baseUrl = serverUrl.replace(/\/+$/, '');
  const localHttpsEnabled = connectionMode() === 'LOCAL' && String(process.env.DAKSH_LOCAL_HTTPS_ENABLED || '').trim().toLowerCase() === 'true';
  const lanBaseUrl = localHttpsEnabled ? serverUrl : `http://${lanIp}:${activePort}`;
  const remoteUrl = configuredRemoteAccessUrl();
  const scanUrl = `${baseUrl}/mobile-scanner`;
  const mobileWebUrl = `${baseUrl}/mobile-web`;
  const mobileScannerUrl = mobileWebUrl;
  const connectUrl = `${serverUrl}/api/mobile/connect`;
  const syncUrl = `${serverUrl}/api/mobile/sync`;
  return {
    ip,
    lanIp,
    hostname: parsed.hostname,
    port: (isCloud || localHttpsEnabled) ? publicPort : activePort,
    hostPort,
    serverUrl,
    remoteUrl,
    mdnsUrl: connectionMode() === 'LOCAL' ? serverUrl : '',
    lanUrl: lanBaseUrl,
    scanUrl,
    mobileWebUrl,
    mobileScannerUrl,
    legacyMobileScannerUrl: scanUrl,
    healthUrl: `${serverUrl}/api/health`,
    connectUrl,
    syncUrl
  };
}

module.exports = {
  cleanIpv4,
  detectLanIp,
  lanAddresses,
  detectLanIpForRemote,
  isPrivateLanIp,
  isLocalhostUrl,
  isPlaceholderPublicUrl,
  configuredRemoteAccessUrl,
  parseRequestHost,
  publicBaseUrl,
  serverInfo
};
