import 'package:connectivity_plus/connectivity_plus.dart';

import '../models/scan_record.dart';
import 'api_client.dart';
import 'correction_retry_policy.dart';
import 'local_database.dart';
import 'settings_store.dart';

class SyncService {
  SyncService({SettingsStore? settings, LocalDatabase? database})
      : settings = settings ?? SettingsStore(),
        database = database ?? LocalDatabase.instance;

  static Future<SyncResult>? _globalSyncFuture;

  final SettingsStore settings;
  final LocalDatabase database;

  Future<bool> get hasNetwork async {
    final result = await Connectivity().checkConnectivity();
    return result != ConnectivityResult.none;
  }

  Set<String> _recordKeys(ScanRecord record) => {
        record.localId,
        record.serverSyncId,
      }.map((value) => value.trim()).where((value) => value.isNotEmpty).toSet();

  Set<String> _logKeys(Map<String, dynamic> log) {
    const fields = [
      'clientScanId',
      'clientSyncKey',
      'localId',
      'mobileScanId',
      'scanId',
      'uniqueScanId',
      'syncKey',
      'serverSyncId',
    ];
    return fields
        .map((field) => (log[field] ?? '').toString().trim())
        .where((value) => value.isNotEmpty)
        .toSet();
  }

  bool _intersects(Set<String> left, Set<String> right) =>
      left.any(right.contains);

  Map<String, dynamic>? _successfulServerAck(
      Iterable<dynamic> logs, Set<String> recordKeys) {
    for (final item in logs) {
      if (item is! Map) continue;
      final log = Map<String, dynamic>.from(item);
      final status = (log['status'] ?? '').toString().toLowerCase();
      final serverId =
          (log['serverRecordId'] ?? log['id'] ?? log['_id']).toString().trim();
      if ((status == 'synced' || status == 'inserted') &&
          serverId.isNotEmpty &&
          _intersects(recordKeys, _logKeys(log))) {
        return log;
      }
    }
    return null;
  }

  Future<void> _markFailuresFromResponse(List<ScanRecord> pending,
      Map<String, dynamic> data, String fallbackMessage) async {
    final statusByKey = <String, ({String status, String message})>{};
    for (final group in [data['logs'], data['failedRows']]) {
      if (group is! List) continue;
      for (final item in group) {
        if (item is! Map) continue;
        final log = Map<String, dynamic>.from(item);
        final keys = _logKeys(log);
        final message =
            (log['errorMessage'] ?? log['reason'] ?? fallbackMessage)
                .toString();
        final rawStatus = (log['status'] ?? '').toString().toLowerCase();
        final status = switch (rawStatus) {
          'inserted' || 'synced' || 'accepted' => 'Synced',
          'duplicate' => 'Duplicate',
          'failed' || 'invalid' || 'rejected' => 'Failed',
          _ => '',
        };
        if (status.isEmpty) continue;
        for (final key in keys) {
          statusByKey[key] = (status: status, message: message);
        }
      }
    }

    var matched = false;
    final completedAt = (data['completedAt'] ?? '').toString();
    for (final record in pending) {
      final keys = _recordKeys(record);
      var matchedResult = <String, String>{'status': '', 'message': ''};
      for (final key in keys) {
        if (statusByKey.containsKey(key)) {
          final result = statusByKey[key]!;
          matchedResult = {'status': result.status, 'message': result.message};
          break;
        }
      }
      final status = matchedResult['status'] ?? '';
      if (status.isEmpty) continue;
      await database.updateStatus(record.localId, status,
          serverSyncId: status == 'Failed' ? '' : completedAt,
          errorMessage: status == 'Failed'
              ? (matchedResult['message']!.isEmpty
                  ? fallbackMessage
                  : matchedResult['message']!)
              : status == 'Duplicate'
                  ? matchedResult['message']!
                  : '');
      matched = true;
    }

    if (!matched && data['success'] == false) {
      for (final record in pending) {
        await database.updateStatus(record.localId, 'Failed',
            errorMessage: fallbackMessage);
      }
    }
  }

  Future<SyncResult> syncPending({bool includeFailed = false}) {
    final running = _globalSyncFuture;
    if (running != null) return running;
    final future = _syncPendingBatch(includeFailed: includeFailed);
    _globalSyncFuture = future;
    return future.whenComplete(() {
      if (identical(_globalSyncFuture, future)) {
        _globalSyncFuture = null;
      }
    });
  }

  /// Applies an operator-confirmed quantity addition after the server reports
  /// an existing manual inward part in the same bin. Reusing the scan's local
  /// ID makes retries idempotent on the server.
  Future<SyncResult> confirmManualQuantityAddition(ScanRecord record) async {
    if (record.scanType.toUpperCase() != 'INWARD' ||
        record.quantity <= 0 ||
        record.localId.trim().isEmpty) {
      return SyncResult(false, 'This scan cannot add manual quantity.',
          synced: 0, serverReached: false);
    }
    final confirmed = record.copyWith(metadata: {
      ...record.metadata,
      'confirmAddQuantity': true,
      'addManualQuantity': true,
      'manualAddRequestId': record.localId,
      'requestedQty': record.quantity,
    });
    try {
      final data = await ApiClient(settings).syncBulk([confirmed]);
      final logs = data['logs'] as List? ?? const [];
      final successLog = _successfulServerAck(logs, _recordKeys(record));
      if (data['success'] != true || successLog == null) {
        final failed = logs.whereType<Map>().firstWhere(
              (item) =>
                  (item['status'] ?? '').toString().toLowerCase() == 'failed',
              orElse: () => const {},
            );
        final message = (failed['errorMessage'] ??
                failed['reason'] ??
                data['message'] ??
                'Could not add the scanned quantity.')
            .toString();
        return SyncResult(false, message, synced: 0, serverReached: true);
      }
      final message = logs.whereType<Map>().map((item) {
        return (item['errorMessage'] ?? item['reason'] ?? '').toString();
      }).firstWhere((value) => value.isNotEmpty,
          orElse: () =>
              'Added ${record.quantity} more to ${record.binLocation}.');
      await database.updateResolvedScan(record.withServerAcknowledgement(
          successLog, (data['completedAt'] ?? '').toString()));
      return SyncResult(true, message, synced: 1, serverReached: true);
    } on ApiException catch (error) {
      return SyncResult(false, error.message,
          synced: 0, serverReached: error.statusCode != null);
    } catch (error) {
      return SyncResult(false, error.toString(),
          synced: 0, serverReached: false);
    }
  }

  Future<bool> _saveCorrectionFailure(
    ScanRecord record,
    Map<String, dynamic> pending,
    String message, {
    required bool retryable,
  }) async {
    final attempt = (int.tryParse('${pending['retryCount'] ?? 0}') ?? 0) + 1;
    final shouldRetry =
        CorrectionRetryPolicy.canRetry(retryable: retryable, attempt: attempt);
    final updatedPending = Map<String, dynamic>.from(pending)
      ..['retryCount'] = attempt
      ..['nextAttemptAt'] = shouldRetry
          ? DateTime.now()
              .add(CorrectionRetryPolicy.delayForAttempt(attempt))
              .toUtc()
              .toIso8601String()
          : '';
    final metadata = Map<String, dynamic>.from(record.metadata)
      ..['pendingCorrection'] = updatedPending;
    await database.updateResolvedScan(record.copyWith(
      status: shouldRetry ? 'Correction Pending' : 'Failed',
      quantity: shouldRetry
          ? record.quantity
          : int.tryParse('${pending['previousQuantity'] ?? record.quantity}') ??
              record.quantity,
      binLocation: shouldRetry
          ? record.binLocation
          : (pending['previousBinLocation'] ?? record.binLocation).toString(),
      metadata: metadata,
      errorMessage: message,
    ));
    return shouldRetry;
  }

  Future<SyncResult> _syncPendingBatch({required bool includeFailed}) async {
    if (!await hasNetwork) {
      return SyncResult(false, 'Offline', synced: 0, serverReached: false);
    }

    var corrected = 0;
    var correctionRetryPending = false;
    var correctionDeferred = false;
    var correctionRetryMessage = '';
    var correctionFailureMessage = '';
    var correctionServerReached = false;
    for (final queuedRecord
        in await database.pendingCorrections(includeFailed: includeFailed)) {
      var record = queuedRecord;
      final pending = Map<String, dynamic>.from(
          record.metadata['pendingCorrection'] as Map);
      final explicitRetry = record.status == 'Failed' && includeFailed;
      if (!explicitRetry &&
          !CorrectionRetryPolicy.isDue(pending['nextAttemptAt'])) {
        correctionDeferred = true;
        continue;
      }
      if (explicitRetry) {
        pending
          ..['retryCount'] = 0
          ..['nextAttemptAt'] = '';
        record = record.copyWith(
          status: 'Correction Pending',
          quantity: pending['quantity'] == null
              ? record.quantity
              : int.tryParse('${pending['quantity']}') ?? record.quantity,
          binLocation:
              (pending['binLocation'] ?? record.binLocation).toString(),
          metadata: {
            ...record.metadata,
            'pendingCorrection': pending,
          },
          errorMessage: '',
        );
        await database.updateResolvedScan(record);
      }
      try {
        final response = await ApiClient(settings).correctScan(
          scanId: record.serverRecordId,
          scanIds: {
            record.serverRecordId,
            record.localId,
            ...record.metadata.entries
                .where((entry) => const {
                      'serverRecordId',
                      'id',
                      '_id',
                      'uniqueScanId',
                      'scanId',
                      'syncKey',
                      'clientScanId',
                      'clientSyncKey',
                      'localSyncKey',
                      'mobileScanId',
                    }.contains(entry.key))
                .map((entry) => entry.value.toString()),
          }.map((id) => id.trim()).where((id) => id.isNotEmpty).toList(),
          dealerCode: record.dealerCode,
          deviceId: record.deviceId,
          correctionId: (pending['correctionId'] ?? '').toString(),
          reason: (pending['reason'] ?? '').toString(),
          quantity: pending['quantity'] == null
              ? null
              : int.tryParse('${pending['quantity']}'),
          binLocation: pending['binLocation']?.toString(),
          expectedUpdatedAt: (pending['expectedUpdatedAt'] ?? '').toString(),
          expectedPreviousBinLocation:
              (pending['previousBinLocation'] ?? '').toString(),
          expectedPreviousQuantity: pending['previousQuantity'] == null
              ? null
              : int.tryParse('${pending['previousQuantity']}'),
        );
        correctionServerReached = true;
        if (response['success'] != true || response['scan'] is! Map) {
          throw ApiException('Correction confirmation missing from server',
              retryable: true);
        }
        final serverScan = ScanRecord.fromServerMap(
            Map<String, dynamic>.from(response['scan'] as Map));
        final metadata = Map<String, dynamic>.from(record.metadata)
          ..remove('pendingCorrection');
        metadata.addAll(serverScan.metadata);
        metadata.remove('pendingCorrection');
        await database.updateResolvedScan(record.copyWith(
          status: 'Synced',
          quantity: serverScan.quantity,
          binLocation: serverScan.binLocation,
          serverSyncId: serverScan.serverSyncId.isNotEmpty
              ? serverScan.serverSyncId
              : record.serverSyncId,
          metadata: metadata,
          errorMessage: '',
        ));
        corrected++;
      } on ApiException catch (error) {
        if (error.statusCode != null) correctionServerReached = true;
        final status = error.statusCode;
        if (error.statusCode == 401) await settings.clearSession();
        final missingRoute = status == 404 &&
            error.message.toLowerCase().contains('api endpoint not found');
        final retryable = status == 404
            ? missingRoute
            : status == 401
                ? false
                : error.retryable || status == 408 || status == 429;
        final retry = await _saveCorrectionFailure(
          record,
          pending,
          error.message,
          retryable: retryable,
        );
        if (retry) {
          correctionRetryPending = true;
          correctionRetryMessage = error.message;
        } else {
          correctionFailureMessage = error.message;
        }
      } catch (error) {
        final retry = await _saveCorrectionFailure(
            record, pending, error.toString(),
            retryable: true);
        if (retry) {
          correctionRetryPending = true;
          correctionRetryMessage = error.toString();
        } else {
          correctionFailureMessage = error.toString();
        }
      }
    }

    final queued = await database.pendingScans(includeFailed: includeFailed);
    // Each batch retains its original dealer even after the login dealer changes.
    final batchDealer = queued.isEmpty ? '' : queued.first.dealerCode;
    final pending =
        queued.where((record) => record.dealerCode == batchDealer).toList();
    if (pending.isNotEmpty && batchDealer.trim().isEmpty) {
      for (final record in pending) {
        await database.updateStatus(record.localId, 'Failed',
            errorMessage:
                'Original dealer is missing. Review this scan before syncing.');
      }
      return SyncResult(false, 'Queued scans have no original dealer',
          synced: 0, serverReached: false);
    }
    if (pending.isEmpty) {
      if (correctionFailureMessage.isNotEmpty) {
        return SyncResult(false, correctionFailureMessage,
            synced: corrected, serverReached: true);
      }
      if (correctionRetryPending) {
        return SyncResult(
            false,
            correctionRetryMessage.isEmpty
                ? 'Correction pending - retry scheduled'
                : 'Correction pending - retry scheduled: $correctionRetryMessage',
            synced: corrected,
            serverReached: correctionServerReached);
      }
      if (correctionDeferred) {
        return SyncResult(false, 'Correction pending - retry scheduled',
            synced: corrected, serverReached: correctionServerReached);
      }
      try {
        await ApiClient(settings).health();
        return SyncResult(true,
            corrected > 0 ? 'Corrections synchronized' : 'No pending records',
            synced: corrected, serverReached: true);
      } catch (_) {
        return SyncResult(true, 'No pending records',
            synced: corrected, serverReached: false);
      }
    }

    try {
      final data = await ApiClient(settings).syncBulk(pending);
      // Camera adapters queue raw input. The shared backend parser supplies the
      // authoritative part, UPI, description and quantity after online/offline sync.
      final recordByKey = <String, ScanRecord>{};
      for (final record in pending) {
        for (final key in _recordKeys(record)) {
          recordByKey.putIfAbsent(key, () => record);
        }
      }
      final resolvedByLocalId = <String, ScanRecord>{};
      for (final item in (data['insertedRecords'] as List? ?? const [])) {
        if (item is! Map) continue;
        final saved = Map<String, dynamic>.from(item);
        ScanRecord? record;
        for (final key in _logKeys(saved)) {
          record = recordByKey[key];
          if (record != null) break;
        }
        if (record != null) {
          resolvedByLocalId[record.localId] = record.copyWith(
            partNumber: (saved['partNumber'] ?? '').toString(),
            quantity:
                int.tryParse('${saved['qty'] ?? saved['quantity'] ?? 1}') ?? 1,
            binLocation:
                (saved['binLocation'] ?? record.binLocation).toString(),
            metadata: {
              ...record.metadata,
              ...saved,
              'rawDecodedValue': record.rawValue
            },
          );
        }
      }
      if (resolvedByLocalId.isNotEmpty) {
        await database.updateResolvedScans(resolvedByLocalId.values.toList());
      }
      // Check for server-provided date diagnostics and warn if device clock is skewed
      var hasClockSkew = false;
      try {
        final diag = data['dateDiagnostics'];
        if (diag is Map) {
          final serverUtc = diag['serverUtcTime'] ?? '';
          final mobileUtc = diag['mobileReceivedTimeUtc'] ?? '';
          if (serverUtc is String &&
              serverUtc.isNotEmpty &&
              mobileUtc is String &&
              mobileUtc.isNotEmpty) {
            final serverTime = DateTime.tryParse(serverUtc);
            final mobileTime = DateTime.tryParse(mobileUtc);
            if (serverTime != null && mobileTime != null) {
              final skew =
                  serverTime.difference(mobileTime).inMilliseconds.abs();
              if (skew > 5 * 60 * 1000) {
                hasClockSkew = true;
                final warn =
                    'Warning: device clock differs from server by ${(skew / 60000).toStringAsFixed(1)} minutes. Server time used.';
                data['message'] = '${data['message'] ?? ''} \n$warn';
              }
            }
          }
        }
      } catch (_) {}
      final logs = (data['logs'] ?? []) as List<dynamic>;
      var synced = 0;
      final completedKeys = <String>{};
      final duplicateByKey = <String, String>{};
      final serverAckByKey = <String, Map<String, dynamic>>{};
      final duplicateRecords = <ScanRecord>[];
      final failedByKey = <String, String>{};
      final touchedLocalIds = <String>{};
      final completedAt = (data['completedAt'] ?? '').toString();

      if (logs.isEmpty && data['success'] == true) {
        for (final record in pending) {
          await database.updateStatus(record.localId, 'Synced',
              serverSyncId: completedAt);
          synced += 1;
        }
      } else {
        for (final item in logs) {
          final log = Map<String, dynamic>.from(item as Map);
          final keys = _logKeys(log);
          final status = (log['status'] ?? '').toString().toLowerCase();
          if (keys.isEmpty) continue;
          if (status == 'inserted' ||
              status == 'synced' ||
              status == 'duplicate') {
            completedKeys.addAll(keys);
            if (status != 'duplicate' &&
                _successfulServerAck([log], keys) != null) {
              for (final key in keys) {
                serverAckByKey[key] = log;
              }
            }
            if (status == 'duplicate') {
              final message = (log['errorMessage'] ??
                      log['reason'] ??
                      'Duplicate scan skipped')
                  .toString();
              for (final key in keys) {
                duplicateByKey[key] = message;
              }
            }
          } else if (status == 'failed' || status == 'invalid') {
            final message = (log['errorMessage'] ?? 'Sync failed').toString();
            for (final key in keys) {
              failedByKey[key] = message;
            }
          }
        }

        for (final record in pending) {
          final keys = _recordKeys(record);
          var failedKey = '';
          for (final key in keys) {
            if (failedByKey.containsKey(key)) {
              failedKey = key;
              break;
            }
          }
          if (failedKey.isNotEmpty) {
            await database.updateStatus(record.localId, 'Failed',
                errorMessage: failedByKey[failedKey] ?? 'Sync failed');
            touchedLocalIds.add(record.localId);
            continue;
          }
          var duplicateKey = '';
          for (final key in keys) {
            if (duplicateByKey.containsKey(key)) {
              duplicateKey = key;
              break;
            }
          }
          if (duplicateKey.isNotEmpty) {
            await database.updateStatus(record.localId, 'Duplicate',
                serverSyncId: completedAt,
                errorMessage: duplicateByKey[duplicateKey] ?? '');
            duplicateRecords.add(record.copyWith(
                status: 'Duplicate',
                errorMessage: duplicateByKey[duplicateKey] ??
                    'This code was already scanned.'));
            touchedLocalIds.add(record.localId);
            continue;
          }
          if (_intersects(keys, completedKeys)) {
            Map<String, dynamic>? serverAck;
            for (final key in keys) {
              serverAck = serverAckByKey[key];
              if (serverAck != null) break;
            }
            if (serverAck != null) {
              await database.updateResolvedScan(
                  record.withServerAcknowledgement(serverAck, completedAt));
            } else {
              await database.updateStatus(record.localId, 'Synced',
                  serverSyncId: completedAt);
            }
            touchedLocalIds.add(record.localId);
            synced += 1;
          }
        }

        final failedCount =
            int.tryParse('${data['failedCount'] ?? data['failed'] ?? 0}') ?? 0;
        final responseHasFailures = failedByKey.isNotEmpty || failedCount > 0;
        if (data['success'] == true &&
            !responseHasFailures &&
            pending
                .any((record) => !touchedLocalIds.contains(record.localId))) {
          for (final record in pending) {
            if (touchedLocalIds.contains(record.localId)) continue;
            await database.updateStatus(record.localId, 'Synced',
                serverSyncId: completedAt);
            synced += 1;
          }
        }
      }

      final correctionOk = correctionFailureMessage.isEmpty &&
          !correctionRetryPending &&
          !correctionDeferred;
      return SyncResult(
          correctionOk,
          correctionFailureMessage.isNotEmpty
              ? correctionFailureMessage
              : correctionRetryPending
                  ? correctionRetryMessage.isEmpty
                      ? 'Correction pending - retry scheduled'
                      : 'Correction pending - retry scheduled: $correctionRetryMessage'
                  : correctionDeferred
                      ? 'Correction pending - retry scheduled'
                      : (data['message'] ?? 'Sync completed').toString(),
          synced: synced + corrected,
          serverReached: true,
          hasClockSkew: hasClockSkew,
          duplicateRecords: duplicateRecords);
    } on ApiException catch (error) {
      final statusCode = error.statusCode ?? 0;
      if (statusCode == 401) {
        // Keep the scan queue intact. An expired session must not convert
        // Pending scans into lost/failed records or clear their local data.
        for (final record in pending) {
          await database.updateStatus(record.localId, 'Pending',
              errorMessage:
                  'Authentication expired. Login again, then retry sync.');
        }
        await settings.clearSession();
      }
      final hasRowFailureDetails = (error.data['logs'] is List &&
              (error.data['logs'] as List).isNotEmpty) ||
          (error.data['failedRows'] is List &&
              (error.data['failedRows'] as List).isNotEmpty);
      final shouldMarkFailed = error.data['success'] == false ||
          statusCode == 422 ||
          (hasRowFailureDetails &&
              statusCode >= 400 &&
              statusCode < 500 &&
              statusCode != 401 &&
              statusCode != 403 &&
              statusCode != 408);
      if (shouldMarkFailed) {
        await _markFailuresFromResponse(pending, error.data, error.message);
      }
      return SyncResult(false, error.message,
          synced: 0, serverReached: error.statusCode != null);
    } catch (error) {
      return SyncResult(false, error.toString(),
          synced: 0, serverReached: false);
    }
  }
}

class SyncResult {
  SyncResult(this.success, this.message,
      {required this.synced,
      this.serverReached = false,
      this.hasClockSkew = false,
      this.duplicateRecords = const []});

  final bool success;
  final String message;
  final int synced;
  final bool serverReached;
  final bool hasClockSkew;
  final List<ScanRecord> duplicateRecords;
}

