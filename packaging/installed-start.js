// Entry point for the installed, self-contained Windows application.
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');

const appRoot = path.resolve(__dirname, '..');
const dataRoot = process.env.PERFECT_DAKSH_DATA_ROOT || path.join(process.env.LOCALAPPDATA || os.homedir(), 'Perfect Daksh Data');
const pgBin = path.join(appRoot, 'postgres', 'bin');
const pgData = path.join(dataRoot, 'postgres');
const envPath = path.join(dataRoot, 'settings.env');
const logPath = path.join(dataRoot, 'startup.log');
const pgPort = Number(process.env.PERFECT_DAKSH_PG_PORT || 55443);
const backendPort = Number(process.env.PERFECT_DAKSH_HTTP_PORT || 3302);
const securePort = Number(process.env.PERFECT_DAKSH_HTTPS_PORT || 3444);
fs.mkdirSync(dataRoot, { recursive: true });

function log(message) {
  fs.appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`);
}

function run(executable, args, extraEnv = {}) {
  const result = spawnSync(executable, args, {
    cwd: appRoot, env: { ...process.env, PATH: `${pgBin};${process.env.PATH || ''}`, ...extraEnv },
    encoding: 'utf8', windowsHide: true, timeout: 120000
  });
  if (result.status !== 0) throw new Error(`${path.basename(executable)} failed: ${(result.error?.message || result.stderr || result.stdout || '').trim()}`);
  return (result.stdout || '').trim();
}

function settings() {
  if (!fs.existsSync(envPath)) {
    const password = crypto.randomBytes(24).toString('hex');
    const secret = crypto.randomBytes(48).toString('hex');
    const admin = crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(envPath, `PG_PASSWORD=${password}\nJWT_SECRET=${secret}\nADMIN_PASSWORD=${admin}\n`, { flag: 'wx' });
  }
  const values = Object.fromEntries(fs.readFileSync(envPath, 'utf8').split(/\r?\n/)
    .filter((line) => /^[A-Z_]+=.*/.test(line)).map((line) => {
      const index = line.indexOf('=');
      return [line.slice(0, index), line.slice(index + 1)];
    }));
  if (!/^[a-f0-9]{48}$/.test(values.PG_PASSWORD) || !/^[a-f0-9]{96}$/.test(values.JWT_SECRET)
      || !/^[a-f0-9]{32}$/.test(values.ADMIN_PASSWORD)) {
    throw new Error('Installed settings are incomplete. See settings.env in Perfect Daksh Data.');
  }
  return values;
}

function startDatabase(values) {
  const pgEnv = { PGPASSWORD: values.PG_PASSWORD };
  if (!fs.existsSync(path.join(pgData, 'PG_VERSION'))) {
    const passwordFile = path.join(dataRoot, 'initdb-password.tmp');
    fs.writeFileSync(passwordFile, `${values.PG_PASSWORD}\n`, { flag: 'wx' });
    try {
      run(path.join(pgBin, 'initdb.exe'), ['-D', pgData, '-U', 'daksh_app', '--encoding=UTF8',
        '--auth-local=scram-sha-256', '--auth-host=scram-sha-256', `--pwfile=${passwordFile}`]);
    } finally {
      fs.rmSync(passwordFile, { force: true });
    }
  }
  const pgCtl = path.join(pgBin, 'pg_ctl.exe');
  const status = spawnSync(pgCtl, ['-D', pgData, 'status'], { windowsHide: true, encoding: 'utf8' });
  if (status.status !== 0) {
    // PostgreSQL inherits stdout on Windows. Do not wait on a captured pipe
    // after pg_ctl exits, because the database keeps that pipe open.
    const started = spawnSync(pgCtl, ['-D', pgData, '-l', path.join(dataRoot, 'postgres.log'),
      '-o', `-h 127.0.0.1 -p ${pgPort}`, '-w', 'start'], {
      cwd: appRoot, env: { ...process.env, PATH: `${pgBin};${process.env.PATH || ''}` },
      stdio: 'ignore', windowsHide: true, timeout: 120000
    });
    if (started.status !== 0) throw new Error(`PostgreSQL did not start: ${started.error?.message || `see ${path.join(dataRoot, 'postgres.log')}`}.`);
  }
  const psql = path.join(pgBin, 'psql.exe');
  const exists = run(psql, ['-h', '127.0.0.1', '-p', String(pgPort), '-U', 'daksh_app', '-d', 'postgres',
    '-tAc', "SELECT 1 FROM pg_database WHERE datname='daksh_inventory'"], pgEnv);
  if (exists !== '1') {
    run(path.join(pgBin, 'createdb.exe'), ['-h', '127.0.0.1', '-p', String(pgPort), '-U', 'daksh_app', 'daksh_inventory'], pgEnv);
  }
}

function probe(address) {
  return new Promise((resolve) => {
    const client = address.startsWith('https:') ? https : http;
    const request = client.get(address, { timeout: 2000, rejectUnauthorized: false }, (response) => {
      let body = '';
      response.on('data', (chunk) => { if (body.length < 65536) body += chunk; });
      response.on('end', () => {
        try { resolve(response.statusCode === 200 ? JSON.parse(body) : null); }
        catch { resolve(null); }
      });
    });
    request.on('error', () => resolve(null));
    request.on('timeout', () => request.destroy());
  });
}

function ownServer(response) {
  let expected = '';
  try { expected = fs.readFileSync(path.join(dataRoot, 'config', 'server-id.txt'), 'utf8').trim(); }
  catch { /* A fresh install has no server identity until it starts. */ }
  return Boolean(expected && response?.serverId === expected);
}

function launch(script, environment, name) {
  const output = fs.openSync(path.join(dataRoot, `${name}.log`), 'a');
  try {
    const child = spawn(process.execPath, [script], {
      cwd: appRoot, env: environment, detached: true, windowsHide: true,
      stdio: ['ignore', output, output]
    });
    child.unref();
  } finally {
    fs.closeSync(output);
  }
}

async function waitFor(address, seconds) {
  for (let attempt = 0; attempt < seconds; attempt++) {
    if (ownServer(await probe(address))) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`The application did not become ready at ${address}. See logs in ${dataRoot}.`);
}

async function main() {
  try {
    if (await require('./installed-update').applyPendingUpdate(dataRoot, require('../version.json').version, backendPort)) return;
  } catch (error) { log(`Update deferred: ${error.message}`); }
  const values = settings();
  startDatabase(values);
  const environment = {
    ...process.env,
    PATH: `${pgBin};${process.env.PATH || ''}`,
    NODE_ENV: 'development', DAKSH_DEPLOY_TARGET: 'local', CONNECTION_MODE: 'LOCAL', DAKSH_CONFIG_PATH: envPath,
    HOST: '0.0.0.0', PORT: String(backendPort), APP_PORT: String(backendPort), DAKSH_HTTP_PORT: String(backendPort),
    DAKSH_HTTPS_PORT: String(securePort), DAKSH_LOCAL_HTTPS_ENABLED: 'true',
    DAKSH_HTTPS_DATA_ROOT: path.join(dataRoot, 'https'), DAKSH_DATA_ROOT: dataRoot,
    DAKSH_TRUST_LOCAL_CA: 'true', DAKSH_LICENSE_REQUIRED: 'false',
    DATABASE_URL: `postgresql://daksh_app:${values.PG_PASSWORD}@127.0.0.1:${pgPort}/daksh_inventory?schema=public`,
    JWT_SECRET: values.JWT_SECRET, DEFAULT_ADMIN_USERNAME: 'admin', DAKSH_INSTALLED_OWNER: 'true',
    DEFAULT_ADMIN_PASSWORD: values.ADMIN_PASSWORD, DEFAULT_ADMIN_PIN: ''
  };
  const backend = `http://127.0.0.1:${backendPort}/api/health`;
  const secure = `https://127.0.0.1:${securePort}/api/health`;
  const activeBackend = await probe(backend);
  if (activeBackend && !ownServer(activeBackend)) {
    throw new Error(`Port ${backendPort} belongs to another Daksh server. Close the older application and run Setup again.`);
  }
  if (!activeBackend) launch(path.join(appRoot, 'server.js'), environment, 'backend');
  await waitFor(backend, 120);
  if (process.env.PERFECT_DAKSH_TEST_NO_HTTPS === 'true') {
    log(`Application ready at ${backend}`);
    return;
  }
  const activeHttps = await probe(secure);
  if (activeHttps && !ownServer(activeHttps)) {
    throw new Error(`Port ${securePort} belongs to another Daksh server. Close the older application and run Setup again.`);
  }
  if (!activeHttps) launch(path.join(appRoot, 'scripts', 'local-https-proxy.js'), environment, 'https');
  await waitFor(secure, 60);
  require('./desktop-window').openApplication(`https://127.0.0.1:${securePort}/`, dataRoot, process.env.PERFECT_DAKSH_OPEN_MODE || 'browser');
  launch(path.join(appRoot, 'scripts', 'installed-update.js'), { ...environment, PERFECT_DAKSH_DATA_ROOT: dataRoot }, 'updates');
  log(`Application ready at https://127.0.0.1:${securePort}/`);
}

main().catch((error) => { log(error.stack || error.message); process.exitCode = 1; });
