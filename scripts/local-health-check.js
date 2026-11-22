const http = require('http');
const https = require('https');

const address = process.argv[2];
if (!['http://127.0.0.1:3302/api/health', 'https://127.0.0.1:3444/api/health'].includes(address)) {
  process.exit(2);
}

const client = address.startsWith('https:') ? https : http;
const request = client.get(address, { timeout: 3000, rejectUnauthorized: false }, (response) => {
  response.resume();
  process.exit(response.statusCode === 200 ? 0 : 1);
});
request.on('timeout', () => request.destroy());
request.on('error', () => process.exit(1));
