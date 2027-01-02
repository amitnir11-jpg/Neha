import 'dart:convert';

import 'package:daksh_mobile_scanner/services/api_client.dart';
import 'package:daksh_mobile_scanner/services/settings_store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

class _TestSettings extends SettingsStore {
  static const url = 'https://dakshinventory.up.railway.app';

  @override
  Future<String> get serverUrl async => url;

  @override
  Future<String> get savedServerUrl async => url;

  @override
  Future<String> get remoteServerUrl async => url;

  @override
  Future<String> get pairedLocalServerUrl async => '';

  @override
  Future<String> get token async => 'mock-token';

  @override
  Future<Map<String, String>> get session async => {};

  @override
  Future<String> get dealerCode async => 'D1';
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('scan correction sends PATCH with both edited values and auth', () async {
    var requests = 0;
    final client = MockClient((request) async {
      requests++;
      expect(request.method, 'PATCH');
      expect(request.url.host, 'dakshinventory.up.railway.app');
      expect(request.url.path, '/api/mobile/scan/scan-1/correction');
      expect(request.url.queryParameters['dealerCode'], 'D1');
      expect(request.headers['authorization'], 'Bearer mock-token');
      final body = jsonDecode(request.body) as Map<String, dynamic>;
      expect(body['quantity'], 4);
      expect(body['binLocation'], 'E4');
      expect(body['correctionId'], 'correction-1');
      expect(body['deviceId'], 'device-1');
      expect(body['reason'], 'Physical count correction');
      expect(body['expectedUpdatedAt'], '2026-12-29T04:00:00.000Z');
      expect(body['expectedPreviousBinLocation'], 'A100');
      expect(body['expectedPreviousQuantity'], 1);
      expect(body['scanIds'], ['scan-1', 'client-scan-1']);
      return http.Response(
          '{"success":true,"scan":{"qty":4,"binLocation":"E4"}}', 200);
    });

    final response = await ApiClient(_TestSettings(), client: client)
        .correctScan(
      scanId: 'scan-1',
      dealerCode: 'D1',
      deviceId: 'device-1',
      correctionId: 'correction-1',
      reason: 'Physical count correction',
      scanIds: ['scan-1', 'client-scan-1'],
      quantity: 4,
      binLocation: 'E4',
      expectedUpdatedAt: '2026-12-29T04:00:00.000Z',
      expectedPreviousBinLocation: 'A100',
      expectedPreviousQuantity: 1,
    );
    expect(requests, 1);
    expect(response['success'], isTrue);
    expect(response['scan']['qty'], 4);
    expect(response['scan']['binLocation'], 'E4');
  });

  test('existing GET, POST and PUT requests preserve their methods', () async {
    final methods = <String>[];
    final client = MockClient((request) async {
      methods.add(request.method);
      if (request.method == 'PUT') {
        expect(jsonDecode(request.body)['questionKey'], 'question-1');
      }
      return http.Response('{"success":true}', 200);
    });
    final api = ApiClient(_TestSettings(), client: client);
    await api.health();
    await api.authHeartbeat();
    await api.saveRecoverySecurityQuestion(
        questionKey: 'question-1', answer: 'mock-answer');
    expect(methods, ['GET', 'POST', 'PUT']);
  });
}
