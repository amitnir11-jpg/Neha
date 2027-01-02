const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');

const read = (path) => fs.readFileSync(path, 'utf8');

test('APK preserves the correction method and JSON body', () => {
  const api = read('mobile_scanner_app/lib/services/api_client.dart');
  assert.match(api, /case 'PATCH':\s*return client\.patch\(uri, headers: headers, body: jsonEncode\(body \?\? \{\}\)\)/);
  assert.match(api, /case 'PUT':\s*return client\.put\(/);
  assert.match(api, /\/api\/mobile\/scan\/\$\{Uri\.encodeComponent\(scanId\)\}\/correction',\s*method: 'PATCH'/);
});

test('existing scans use durable correction queue and not new-scan uploads', () => {
  const db = read('mobile_scanner_app/lib/services/local_database.dart');
  const screen = read('mobile_scanner_app/lib/screens/scanner_home_screen.dart');
  const sync = read('mobile_scanner_app/lib/services/sync_service.dart');
  assert.match(db, /COALESCE\(serverSyncId, ''\) = ''/);
  assert.match(db, /Future<void> saveCorrection\(ScanRecord record\)[\s\S]*?db\.transaction/);
  assert.match(db, /hasPendingCorrection = 1 AND status = \?/);
  assert.match(db, /whereArgs: includeFailed\s*\?\s*\['Correction Pending', 'Failed'\]\s*:\s*\['Correction Pending'\]/);
  assert.match(screen, /await _database\.saveCorrection\(updated\)/);
  assert.match(screen, /await _database\.scanById\(scan\.localId\)/);
  assert.match(sync, /response\['success'\] != true \|\| response\['scan'\] is! Map/);
  assert.match(sync, /api endpoint not found/);
  assert.match(sync, /Future<bool> _saveCorrectionFailure/);
  assert.match(sync, /status: shouldRetry \? 'Correction Pending' : 'Failed'/);
});

test('recent server scan rows provide a version for stale-edit protection', () => {
  const source = read('routes/mobile.js');
  assert.match(source, /timestamp scanTime createdAt updatedAt/);
  assert.match(source, /updatedAt: scan\.updatedAt \|\| timestamp/);
  assert.match(source, /scanId: clean\(scan\.scanId \|\| scan\.uniqueScanId \|\| scan\.syncKey \|\| scan\._id\)/);
});
