import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;
import 'package:http/io_client.dart';

import '../models/dealer.dart';
import '../models/scan_record.dart';
import '../models/session.dart';
import 'settings_store.dart';

const mobileAppVersionName = 'Daksh Scan Lite v1.2.52';

class ApiException implements Exception {
  ApiException(this.message,
      {this.statusCode, this.data = const {}, this.retryable = false});
  final String message;
  final int? statusCode;
  final Map<String, dynamic> data;
  final bool retryable;

  @override
  String toString() => message;
}

class ApiClient {
  ApiClient(this.settings, {http.Client? client})
      : _client = client ?? _defaultClient,
        _usesInjectedClient = client != null;

  static final http.Client _defaultClient = http.Client();

  final SettingsStore settings;
  final http.Client _client;
  final bool _usesInjectedClient;

  static List<String> candidateBaseUrls({
    required String savedBaseUrl,
    String remoteServerUrl = '',
    String pairedLocalServerUrl = '',
    bool preferRemote = false,
    String localServerUrl = SettingsStore.localServerUrl,
    String productionServerUrl = SettingsStore.productionServerUrl,
  }) {
    final normalizedSaved = SettingsStore.normalizeServerUrl(savedBaseUrl);
    final candidates = <String>[];
    void addCandidate(String value) {
      final normalized = SettingsStore.normalizeServerUrl(value);
      if (normalized.isEmpty ||
          SettingsStore.isPhoneLocalhostUrl(normalized) ||
          candidates.contains(normalized)) {
        return;
      }
      candidates.add(normalized);
    }

    final normalizedRemote = SettingsStore.normalizeServerUrl(remoteServerUrl);
    if (preferRemote) {
      addCandidate(normalizedRemote);
      // Android reports the hotspot owner as using "mobile" connectivity,
      // even though a PC connected to that hotspot is reachable on its paired
      // private LAN address. A QR-scanned LAN endpoint is trusted only for a
      // short, single fallback attempt when no remote endpoint was supplied.
      if (candidates.isEmpty) addCandidate(pairedLocalServerUrl);
      // Cellular networks cannot reach .local or RFC1918 LAN endpoints. Do
      // not use an unpaired private address or replace a useful remote error
      // with a misleading daksh.local host lookup failure.
      if (candidates.isEmpty &&
          SettingsStore.normalizeRemoteServerUrl(normalizedSaved).isNotEmpty) {
        addCandidate(normalizedSaved);
      }
      if (candidates.isEmpty &&
          SettingsStore.isEnvironmentPinned &&
          SettingsStore.normalizeRemoteServerUrl(productionServerUrl)
              .isNotEmpty) {
        addCandidate(productionServerUrl);
      }
      return candidates;
    }
    addCandidate(pairedLocalServerUrl);
    addCandidate(normalizedSaved);
    addCandidate(normalizedRemote);
    if (normalizedSaved.isEmpty) {
      addCandidate(productionServerUrl);
      addCandidate(localServerUrl);
    } else if (SettingsStore.isLocalNetworkServerUrl(normalizedSaved) &&
        SettingsStore.normalizeServerUrl(pairedLocalServerUrl).isEmpty) {
      addCandidate(productionServerUrl);
      addCandidate(localServerUrl);
    }
    return candidates;
  }

  Future<Map<String, dynamic>> _request(
    String path, {
    String method = 'GET',
    Map<String, dynamic>? body,
    bool auth = true,
    bool fast = false,
    Duration timeout = const Duration(seconds: 8),
  }) async {
    final savedBaseUrl =
        SettingsStore.normalizeServerUrl(await settings.savedServerUrl);
    final remoteServerUrl = await settings.remoteServerUrl;
    final pairedLocalServerUrl = await settings.pairedLocalServerUrl;
    final preferRemote = await _isUsingMobileData();
    // A public HTTPS endpoint is preferred on cellular data. The LAN URL
    // remains the first choice on Wi-Fi, preserving fast offline operation.
    final availableCandidates = candidateBaseUrls(
      savedBaseUrl: savedBaseUrl,
      remoteServerUrl: remoteServerUrl,
      pairedLocalServerUrl: pairedLocalServerUrl,
      preferRemote: preferRemote,
    );
    final candidates =
        fast ? availableCandidates.take(1).toList() : availableCandidates;
    ApiException? lastApiError;
    Object? lastError;

    for (final baseUrl in candidates) {
      final hotspotLanFallback = preferRemote &&
          remoteServerUrl.isEmpty &&
          SettingsStore.isLocalNetworkServerUrl(baseUrl);
      final attemptCount = fast || hotspotLanFallback ? 1 : 2;
      final requestTimeout = hotspotLanFallback && timeout.inSeconds > 4
          ? const Duration(seconds: 4)
          : timeout;
      for (var attempt = 0; attempt < attemptCount; attempt++) {
        try {
          final data = await _requestOnce(baseUrl, path,
              method: method, body: body, auth: auth, timeout: requestTimeout);
          if (!preferRemote && baseUrl != savedBaseUrl) {
            await settings.saveServerUrl(baseUrl);
          }
          return data;
        } on ApiException catch (error) {
          lastApiError = error;
          if (!error.retryable) rethrow;
          if (fast || hotspotLanFallback || attempt == attemptCount - 1) break;
          await Future.delayed(Duration(milliseconds: 400 * (attempt + 1)));
        } catch (error) {
          lastError = error;
          if (fast || hotspotLanFallback || attempt == attemptCount - 1) break;
          await Future.delayed(Duration(milliseconds: 400 * (attempt + 1)));
        }
      }
    }

    if (lastApiError != null) throw lastApiError;
    throw ApiException(
        _transportFailureMessage(candidates, lastError,
            usingMobileData: preferRemote,
            hasRemoteEndpoint: remoteServerUrl.isNotEmpty,
            hasPairedLocalEndpoint: pairedLocalServerUrl.isNotEmpty),
        retryable: true);
  }

  Future<bool> _isUsingMobileData() async {
    try {
      return await Connectivity().checkConnectivity() ==
          ConnectivityResult.mobile;
    } catch (_) {
      return false;
    }
  }

  static String _transportFailureMessage(
    List<String> candidates,
    Object? error, {
    bool usingMobileData = false,
    bool hasRemoteEndpoint = false,
    bool hasPairedLocalEndpoint = false,
  }) {
    final target = candidates.isEmpty
        ? 'the configured Daksh server'
        : candidates.join(', ');
    final detail = error == null ? '' : ' Last error: ${error.toString()}';
    if (usingMobileData && !hasRemoteEndpoint) {
      if (hasPairedLocalEndpoint) {
        return 'Cannot reach the paired Daksh PC over this phone hotspot. Keep the PC connected to this hotspot and allow connected devices, then try again. For login away from the PC, configure a secure remote URL on the Daksh PC and refresh its pairing QR.$detail';
      }
      return 'This Daksh PC has no secure remote URL in its pairing QR. Configure remote access on the PC, refresh the QR, and scan it again to log in over mobile data.';
    }
    return 'Cannot reach Daksh server at $target. Make sure the Daksh PC app is running and the configured network endpoint is available.$detail';
  }

  Future<Map<String, dynamic>> _requestOnce(
    String baseUrl,
    String path, {
    required String method,
    Map<String, dynamic>? body,
    required bool auth,
    required Duration timeout,
  }) async {
    var uri = Uri.parse('$baseUrl$path');
    if (auth && !uri.path.startsWith('/api/auth/')) {
      final dealer = (body?['dealerCode'] ??
              uri.queryParameters['dealerCode'] ??
              await settings.dealerCode)
          .toString();
      if (dealer.isNotEmpty) {
        uri = uri.replace(queryParameters: {
          ...uri.queryParameters,
          'dealerCode': dealer,
        });
      }
    }
    final headers = <String, String>{'Content-Type': 'application/json'};
    if (auth) {
      final token = await settings.token;
      if (token.isNotEmpty) headers['Authorization'] = 'Bearer $token';
    }
    final response = await _send(uri,
        method: method, headers: headers, body: body, timeout: timeout);
    final text = response.body.trim();
    dynamic decoded;
    try {
      decoded = text.isEmpty ? <String, dynamic>{} : jsonDecode(text);
    } catch (_) {
      throw ApiException('Unexpected server response',
          statusCode: response.statusCode, retryable: true);
    }
    final data = decoded is Map<String, dynamic>
        ? decoded
        : <String, dynamic>{'data': decoded};
    if (response.statusCode < 200 ||
        response.statusCode >= 300 ||
        data['success'] == false) {
      final retryable = response.statusCode >= 500 ||
          response.statusCode == 404 ||
          response.statusCode == 0;
      throw ApiException((data['message'] ?? 'Request failed').toString(),
          statusCode: response.statusCode, data: data, retryable: retryable);
    }
    return data;
  }

  Future<http.Response> _send(
    Uri uri, {
    required String method,
    required Map<String, String> headers,
    Map<String, dynamic>? body,
    required Duration timeout,
  }) async {
    final pinnedLanClient = await _pairedLanClient(uri);
    try {
      return await _sendWithClient(pinnedLanClient ?? _client, uri,
              method: method, headers: headers, body: body)
          .timeout(timeout);
    } finally {
      pinnedLanClient?.close();
    }
  }

  // A local PC uses a private certificate. It is accepted only after scanning
  // that PC's pairing QR and only when the presented SHA-256 matches the QR.
  // Public/remote HTTPS endpoints always use Android's normal trust store.
  Future<http.Client?> _pairedLanClient(Uri uri) async {
    if (_usesInjectedClient || uri.scheme.toLowerCase() != 'https') return null;
    final pairedUrl =
        SettingsStore.normalizeServerUrl(await settings.pairedLocalServerUrl);
    final fingerprint = await settings.pairedLocalTlsCertificateSha256;
    final pairedUri = Uri.tryParse(pairedUrl);
    if (fingerprint.isEmpty ||
        pairedUri == null ||
        pairedUri.host.toLowerCase() != uri.host.toLowerCase() ||
        pairedUri.port != uri.port ||
        !SettingsStore.isLocalNetworkServerUrl(pairedUrl)) {
      return null;
    }
    final client = HttpClient();
    client.badCertificateCallback = (certificate, host, port) {
      final presented = sha256.convert(certificate.der).toString();
      return host.toLowerCase() == uri.host.toLowerCase() &&
          port == uri.port &&
          presented == fingerprint;
    };
    return IOClient(client);
  }

  Future<http.Response> _sendWithClient(
    http.Client client,
    Uri uri, {
    required String method,
    required Map<String, String> headers,
    Map<String, dynamic>? body,
  }) {
    // Preserve the caller's HTTP verb. Corrections use PATCH and security
    // question updates use PUT; neither can be sent as a GET.
    switch (method.toUpperCase()) {
      case 'GET':
        return client.get(uri, headers: headers);
      case 'POST':
        return client.post(uri, headers: headers, body: jsonEncode(body ?? {}));
      case 'PATCH':
        return client.patch(uri, headers: headers, body: jsonEncode(body ?? {}));
      case 'PUT':
        return client.put(uri, headers: headers, body: jsonEncode(body ?? {}));
      case 'DELETE':
        return client.delete(uri, headers: headers, body: jsonEncode(body ?? {}));
      default:
        throw ArgumentError.value(method, 'method', 'Unsupported HTTP method');
    }
  }

  Future<Map<String, dynamic>> health() => _request('/api/health', auth: false);

  Future<Map<String, dynamic>> authHeartbeat() => _request(
        '/api/auth/heartbeat',
        method: 'POST',
        body: const <String, dynamic>{},
        fast: true,
        timeout: const Duration(seconds: 5),
      );

  Future<Map<String, dynamic>> resolveCode(
          String rawValue, String barcodeFormat,
          {required String dealerCode}) =>
      _request('/api/scans/resolve-code?${Uri(queryParameters: {
            'rawValue': rawValue,
            'barcodeFormat': barcodeFormat,
            'dealerCode': dealerCode
          }).query}');

  Future<Map<String, dynamic>> partStock(String partNumber,
          {required String dealerCode, required String auditId}) =>
      _request('/api/scans/part-summary?${Uri(queryParameters: {
            'partNumber': partNumber,
            'dealerCode': dealerCode,
            'auditId': auditId
          }).query}');

  Future<Map<String, dynamic>> mobileStatus({String deviceId = ''}) async {
    final id = deviceId.isEmpty ? await settings.deviceId : deviceId;
    final query = id.isEmpty ? '' : '?deviceId=${Uri.encodeComponent(id)}';
    return _request('/api/mobile/status$query', auth: false);
  }

  Future<Map<String, dynamic>> resolveInwardBin({
    required String dealerCode,
    required String auditId,
    required String binLocation,
  }) async {
    return _request('/api/scans/resolve-bin',
        method: 'POST',
        body: {
          'dealerCode': dealerCode.trim().toUpperCase(),
          'auditId': auditId.trim(),
          'scanType': 'INWARD',
          'source': 'scanner',
          'binLocation': binLocation.trim().toUpperCase(),
        },
        fast: true,
        timeout: const Duration(seconds: 8));
  }

  Future<Map<String, dynamic>> smartBinCheck({
    required String dealerCode,
    required String auditId,
    required String partNumber,
    required String binLocation,
    required String scanType,
    String partDescription = '',
    int qty = 1,
  }) {
    return _request(
      '/api/scans/smart-bin-check',
      method: 'POST',
      fast: true,
      timeout: const Duration(seconds: 2),
      body: {
        'dealerCode': dealerCode.trim().toUpperCase(),
        'source': 'manual',
        'auditId': auditId.trim(),
        'partNumber': partNumber.trim().toUpperCase(),
        'partDescription': partDescription.trim(),
        'binLocation': binLocation.trim().toUpperCase(),
        'scanType': scanType.trim().toUpperCase(),
        'qty': qty,
      },
    );
  }

  Future<List<Map<String, dynamic>>> masterSearchParts({
    required String query,
    required String dealerCode,
    int limit = 10,
  }) async {
    final q = query.trim().toUpperCase();
    if (q.isEmpty) return [];
    final params = <String, String>{
      'q': q,
      'dealerCode': dealerCode.trim().toUpperCase(),
      'limit': limit.clamp(1, 10).toString(),
    };
    final data = await _request(
      '/api/parts/suggestions?${Uri(queryParameters: params).query}',
      timeout: const Duration(seconds: 5),
    );
    final rows = (data['parts'] ?? data['suggestions'] ?? []) as List<dynamic>;
    return rows
        .whereType<Map>()
        .map((row) => row.map((key, value) => MapEntry(key.toString(), value)))
        .where((row) => (row['partNumber'] ?? row['partNo'] ?? '')
            .toString()
            .trim()
            .isNotEmpty)
        .toList();
  }

  // Canonical Part Master lookup used by the desktop/mobile web scanner too.
  // `defaultQuantity` is calculated on the server from MOQ and is only a
  // suggested editable starting value.
  Future<Map<String, dynamic>> validatePart({
    required String partNumber,
    required String dealerCode,
  }) =>
      _request(
        '/api/mobile/validate-part?${Uri(queryParameters: {
              'partNumber': partNumber.trim().toUpperCase(),
              'dealerCode': dealerCode.trim().toUpperCase(),
            }).query}',
        timeout: const Duration(seconds: 5),
      );

  Future<Map<String, dynamic>> createLocalPart({
    required String dealerCode,
    required String binLocation,
    required String partNumber,
    required String partDescription,
    required String quantity,
    required String mrp,
    required String dlc,
    String category = '',
    String remarks = '',
  }) =>
      _request('/api/local-parts', method: 'POST', body: {
        'dealerCode': dealerCode.trim().toUpperCase(),
        'binLocation': binLocation.trim().toUpperCase(),
        'category': category.trim(),
        'partNumber': partNumber.trim().toUpperCase(),
        'partDescription': partDescription.trim(),
        'quantity': quantity.trim(),
        'mrp': mrp.trim(),
        'dlc': dlc.trim(),
        'remarks': remarks.trim(),
      });

  Future<UserSession> login({
    required String username,
    required String password,
    required String pin,
    required String dealerCode,
    required String deviceId,
  }) async {
    final data = await _request(
      '/api/mobile/login',
      method: 'POST',
      auth: false,
      body: {
        'username': username,
        'password': password,
        'pin': pin,
        'dealerCode': dealerCode,
        'deviceId': deviceId,
        'appVersion': mobileAppVersionName,
      },
    );
    return UserSession.fromLogin(data);
  }

  Future<void> logout() async {
    await _request(
      '/api/auth/logout',
      method: 'POST',
      body: const <String, dynamic>{},
      fast: true,
      timeout: const Duration(seconds: 5),
    );
  }

  Future<String> requestPasswordReset(String identifier) async {
    final data = await _request(
      '/api/auth/forgot-password',
      method: 'POST',
      auth: false,
      body: {'identifier': identifier.trim()},
    );
    return (data['message'] ??
            'If the account exists and has a registered email address, a password reset link has been sent.')
        .toString();
  }

  Future<Map<String, dynamic>> startRecovery({
    required String purpose,
    required String email,
    String username = '',
  }) =>
      _request('/api/auth/recovery/start', method: 'POST', auth: false, body: {
        'purpose': purpose,
        'email': email.trim(),
        'username': username.trim(),
      });

  Future<Map<String, dynamic>> verifyRecoveryEmail({
    required String challengeId,
    required String code,
  }) =>
      _request('/api/auth/recovery/verify-email',
          method: 'POST',
          auth: false,
          body: {
            'challengeId': challengeId,
            'code': code.trim(),
          });

  Future<Map<String, dynamic>> verifyRecoveryAnswer({
    required String challengeId,
    required String questionKey,
    required String answer,
  }) =>
      _request('/api/auth/recovery/verify-answer',
          method: 'POST',
          auth: false,
          body: {
            'challengeId': challengeId,
            'questionKey': questionKey,
            'answer': answer.trim(),
          });

  Future<Map<String, dynamic>> completeRecovery({
    required String grant,
    required String userId,
    required String newPassword,
    required String confirmPassword,
  }) =>
      _request('/api/auth/recovery/complete',
          method: 'POST',
          auth: false,
          body: {
            'grant': grant,
            'userId': userId,
            'newPassword': newPassword,
            'confirmPassword': confirmPassword,
          });

  Future<Map<String, dynamic>> recoveryQuestions() =>
      _request('/api/auth/recovery/questions');

  Future<Map<String, dynamic>> recoverySecurityQuestion() =>
      _request('/api/auth/recovery/security-question');

  Future<Map<String, dynamic>> saveRecoverySecurityQuestion({
    required String questionKey,
    required String answer,
  }) =>
      _request('/api/auth/recovery/security-question', method: 'PUT', body: {
        'questionKey': questionKey,
        'answer': answer,
      });

  Future<List<Dealer>> dealers() async {
    final data = await _request('/api/mobile/dealers');
    final rows = (data['dealers'] ?? data['data'] ?? []) as List<dynamic>;
    return rows
        .map((row) => Dealer.fromJson(Map<String, dynamic>.from(row)))
        .where((dealer) => dealer.code.isNotEmpty)
        .toList();
  }

  Future<Map<String, dynamic>> config({String dealerCode = ''}) async {
    final code = dealerCode.trim().toUpperCase();
    final query =
        code.isEmpty ? '' : '?dealerCode=${Uri.encodeComponent(code)}';
    return _request('/api/mobile/config$query', auth: false);
  }

  Future<Map<String, dynamic>> registerDevice({
    required String deviceId,
    required String dealerCode,
    required String pendingCount,
    required String failedCount,
  }) async {
    final session = await settings.session;
    final serverUrl = await settings.serverUrl;
    return _request(
      '/api/mobile/device-register',
      method: 'POST',
      body: {
        'deviceId': deviceId,
        'deviceName': 'Daksh Android Scanner',
        'model': 'Android',
        'appVersion': mobileAppVersionName,
        'dealerCode': dealerCode,
        'pendingCount': pendingCount,
        'failedCount': failedCount,
        'serverUrl': serverUrl,
        ...session,
      },
    );
  }

  Future<Map<String, dynamic>> syncBulk(List<ScanRecord> scans) async {
    final session = await settings.session;
    final deviceId = await settings.deviceId;
    final dealerCodes = scans.map((scan) => scan.dealerCode).toSet();
    if (dealerCodes.length != 1 || dealerCodes.first.trim().isEmpty) {
      throw ApiException('Sync requires one original dealer per batch',
          retryable: false);
    }
    final dealerCode = dealerCodes.first;
    final scopedSession = Map<String, dynamic>.from(session)
      ..remove('dealerId')
      ..remove('dealer')
      ..remove('activeDealerId')
      ..remove('dealerCode');
    final serverUrl = await settings.serverUrl;
    return _request(
      '/api/mobile/sync-bulk',
      method: 'POST',
      timeout: const Duration(seconds: 30),
      body: {
        'deviceId': deviceId,
        'dealerCode': dealerCode,
        'appVersion': mobileAppVersionName,
        'serverUrl': serverUrl,
        ...scopedSession,
        'activeDealerId': dealerCode,
        'scans': scans.map((scan) => scan.toApiPayload()).toList(),
      },
    );
  }

  Future<Map<String, dynamic>> correctScan({
    required String scanId,
    List<String> scanIds = const [],
    required String dealerCode,
    required String deviceId,
    required String correctionId,
    required String reason,
    int? quantity,
    String? binLocation,
    String expectedUpdatedAt = '',
    String expectedPreviousBinLocation = '',
    int? expectedPreviousQuantity,
  }) async {
    final session = await settings.session;
    final serverUrl = await settings.serverUrl;
    return _request(
      '/api/mobile/scan/${Uri.encodeComponent(scanId)}/correction',
      method: 'PATCH',
      timeout: const Duration(seconds: 8),
      body: {
        ...session,
        'scanIds': scanIds,
        'dealerCode': dealerCode,
        'deviceId': deviceId,
        'correctionId': correctionId,
        'reason': reason,
        if (quantity != null) 'quantity': quantity,
        if (binLocation != null) 'binLocation': binLocation,
        if (expectedUpdatedAt.isNotEmpty)
          'expectedUpdatedAt': expectedUpdatedAt,
        if (expectedPreviousBinLocation.isNotEmpty)
          'expectedPreviousBinLocation': expectedPreviousBinLocation,
        if (expectedPreviousQuantity != null)
          'expectedPreviousQuantity': expectedPreviousQuantity,
        'serverUrl': serverUrl,
      },
    );
  }

  Future<Map<String, dynamic>> syncStatus(String deviceId) {
    return _request(
        '/api/mobile/sync-status?deviceId=${Uri.encodeComponent(deviceId)}');
  }

  Future<Map<String, dynamic>> verifyScan(String value,
      {String dealerCode = ''}) {
    final query = <String, String>{'value': value};
    if (dealerCode.isNotEmpty) query['dealerCode'] = dealerCode;
    return _request(
        '/api/mobile/reports/verify-scan?${Uri(queryParameters: query).query}');
  }

  Future<List<ScanRecord>> recentScans(
      {int limit = 10, String dealerCode = ''}) async {
    final effectiveDealerCode =
        dealerCode.isNotEmpty ? dealerCode : await settings.dealerCode;
    final query = <String, String>{'limit': limit.toString()};
    if (effectiveDealerCode.isNotEmpty) {
      query['dealerCode'] = effectiveDealerCode;
    }
    final data = await _request(
        '/api/mobile/reports/last-scans?${Uri(queryParameters: query).query}');
    final rows = (data['records'] ?? data['rows'] ?? data['data'] ?? [])
        as List<dynamic>;
    return rows
        .whereType<Map>()
        .map((row) => ScanRecord.fromServerMap(Map<String, dynamic>.from(row)))
        .toList();
  }
}

