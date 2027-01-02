import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:daksh_mobile_scanner/models/scan_record.dart';
import 'package:daksh_mobile_scanner/services/api_client.dart';
import 'package:daksh_mobile_scanner/services/correction_retry_policy.dart';
import 'package:daksh_mobile_scanner/services/settings_store.dart';

void main() {
  test('correction API sends PATCH to the existing scan ID endpoint', () async {
    SharedPreferences.setMockInitialValues({});
    final settings = SettingsStore();
    await settings.saveServerUrl('https://api.example.test');
    final requests = <http.Request>[];
    final client = ApiClient(
      settings,
      client: MockClient((request) async {
        requests.add(request);
        return http.Response(
          jsonEncode({
            'success': true,
            'scan': {'id': 'server-row-7', 'scanId': 'client-scan-9'}
          }),
          200,
        );
      }),
    );

    await client.correctScan(
      scanId: 'server-row-7',
      dealerCode: 'D1',
      deviceId: 'device-1',
      correctionId: 'correction-1',
      reason: 'Wrong bin',
      binLocation: 'A-01',
    );

    expect(requests, hasLength(1));
    expect(requests.single.method, 'PATCH');
    expect(
        requests.single.url.path, '/api/mobile/scan/server-row-7/correction');
    expect(jsonDecode(requests.single.body)['binLocation'], 'A-01');
  });

  test(
      'server record ID is preferred while older queued records fall back safely',
      () {
    final scan = ScanRecord(
      localId: 'client-scan-9',
      rawValue: 'raw',
      partNumber: 'PART1',
      quantity: 1,
      binLocation: 'A-01',
      scanType: 'INWARD',
      dealerCode: 'D1',
      userId: 'user-1',
      userName: 'Operator',
      deviceId: 'device-1',
      createdAt: DateTime.utc(2026),
      status: 'Synced',
      metadata: {'id': 'server-row-7'},
    );
    expect(scan.serverRecordId, 'server-row-7');
    expect(scan.copyWith(metadata: const {}).serverRecordId, 'client-scan-9');
    final serverRecord = ScanRecord.fromServerMap({
      'id': 'server-row-8',
      'scanId': 'client-scan-10',
      'partNumber': 'PART1',
      'qty': 1,
      'bin': 'A-01',
    });
    expect(serverRecord.serverRecordId, 'server-row-8');
  });

  test('server sync acknowledgment persists the existing database row ID', () {
    final scan = ScanRecord(
      localId: 'MANUAL:PART1:A-01:time',
      rawValue: 'raw',
      partNumber: 'PART1',
      quantity: 1,
      binLocation: 'A-01',
      scanType: 'INWARD',
      dealerCode: 'D1',
      userId: 'user-1',
      userName: 'Operator',
      deviceId: 'device-1',
      createdAt: DateTime.utc(2026),
      status: 'Pending',
    );

    final synced = scan.withServerAcknowledgement({
      'serverRecordId': 'database-row-12',
      'serverUpdatedAt': '2026-02-01T10:00:00.000Z',
      'quantity': 3,
      'binLocation': 'B-02',
    }, 'sync-1');

    expect(synced.localId, scan.localId);
    expect(synced.serverRecordId, 'database-row-12');
    expect(synced.serverSyncId, 'sync-1');
    expect(synced.status, 'Synced');
    expect(synced.quantity, 3);
    expect(synced.binLocation, 'B-02');
    expect(synced.metadata['updatedAt'], '2026-02-01T10:00:00.000Z');
  });

  test('correction retries use bounded exponential backoff and stop', () {
    expect(
        CorrectionRetryPolicy.delayForAttempt(1), const Duration(seconds: 15));
    expect(
        CorrectionRetryPolicy.delayForAttempt(4), const Duration(seconds: 120));
    expect(
        CorrectionRetryPolicy.delayForAttempt(20), const Duration(minutes: 15));
    expect(CorrectionRetryPolicy.canRetry(retryable: true, attempt: 5), isTrue);
    expect(
        CorrectionRetryPolicy.canRetry(retryable: true, attempt: 6), isFalse);
    expect(
        CorrectionRetryPolicy.canRetry(retryable: false, attempt: 1), isFalse);
  });
}
