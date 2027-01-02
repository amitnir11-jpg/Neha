import 'dart:convert';

import 'package:path/path.dart' as p;
import 'package:sqflite/sqflite.dart';

import '../models/scan_record.dart';

class LocalDatabase {
  LocalDatabase._();
  static final LocalDatabase instance = LocalDatabase._();

  Database? _database;

  Future<Database> get database async {
    if (_database != null) return _database!;
    final path = p.join(await getDatabasesPath(), 'daksh_mobile_scanner.db');
    _database = await openDatabase(
      path,
      version: 6,
      onCreate: (db, version) async {
        await db.execute('''
          CREATE TABLE scans (
            localId TEXT PRIMARY KEY,
            rawValue TEXT NOT NULL,
            partNumber TEXT NOT NULL,
            quantity INTEGER NOT NULL,
            binLocation TEXT NOT NULL,
            scanType TEXT NOT NULL,
            dealerCode TEXT NOT NULL,
            auditId TEXT NOT NULL DEFAULT '',
            userId TEXT NOT NULL,
            userName TEXT NOT NULL,
            deviceId TEXT NOT NULL,
            createdAt TEXT NOT NULL,
            status TEXT NOT NULL,
            source TEXT NOT NULL DEFAULT 'mobile',
            serverSyncId TEXT DEFAULT '',
            errorMessage TEXT DEFAULT '',
            metadata TEXT NOT NULL DEFAULT '{}',
            hasPendingCorrection INTEGER NOT NULL DEFAULT 0
          )
        ''');
        await db.execute(
            'CREATE INDEX idx_scans_status_created ON scans(status, createdAt)');
        await db.execute(
            'CREATE INDEX idx_scans_duplicate ON scans(rawValue, scanType, dealerCode, userId, createdAt)');
        await db.execute(
            'CREATE INDEX idx_scans_duplicate_audit ON scans(rawValue, scanType, dealerCode, auditId, userId, status, createdAt)');
        await db.execute(
            'CREATE INDEX idx_scans_correction_queue ON scans(hasPendingCorrection, status, createdAt)');
      },
      onUpgrade: (db, oldVersion, newVersion) async {
        if (oldVersion < 2) {
          await db.execute(
              "ALTER TABLE scans ADD COLUMN source TEXT NOT NULL DEFAULT 'mobile'");
        }
        if (oldVersion < 3) {
          await db.execute(
              "ALTER TABLE scans ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'");
        }
        if (oldVersion < 4) {
          await db.execute(
              "ALTER TABLE scans ADD COLUMN auditId TEXT NOT NULL DEFAULT ''");
        }
        if (oldVersion < 5) {
          await db.execute(
              'CREATE INDEX idx_scans_duplicate_audit ON scans(rawValue, scanType, dealerCode, auditId, userId, status, createdAt)');
        }
        if (oldVersion < 6) {
          await db.execute(
              'ALTER TABLE scans ADD COLUMN hasPendingCorrection INTEGER NOT NULL DEFAULT 0');
          await db.execute(
              'CREATE INDEX idx_scans_correction_queue ON scans(hasPendingCorrection, status, createdAt)');
          final rows = await db.query(
            'scans',
            columns: ['localId', 'metadata'],
            where: 'status IN (?, ?)',
            whereArgs: ['Correction Pending', 'Failed'],
          );
          for (final row in rows) {
            if (ScanRecord.fromMap(row).metadata['pendingCorrection'] is Map) {
              await db.update(
                'scans',
                {'hasPendingCorrection': 1},
                where: 'localId = ?',
                whereArgs: [row['localId']],
              );
            }
          }
        }
      },
    );
    return _database!;
  }

  Future<void> insertScan(ScanRecord record) async {
    final db = await database;
    await db.insert('scans', record.toMap(),
        conflictAlgorithm: ConflictAlgorithm.ignore);
  }

  Future<int> updateStatus(String localId, String status,
      {String serverSyncId = '', String errorMessage = ''}) async {
    final db = await database;
    return db.update(
      'scans',
      {
        'status': status,
        'serverSyncId': serverSyncId,
        'errorMessage': errorMessage
      },
      where: 'localId = ?',
      whereArgs: [localId],
    );
  }

  Future<void> updateResolvedScan(ScanRecord record) async {
    final db = await database;
    await db.update('scans', record.toMap(),
        where: 'localId = ?', whereArgs: [record.localId]);
  }

  /// A recent server record need not already exist in this phone's database.
  /// Persist the pending edit atomically before attempting any network call.
  Future<void> saveCorrection(ScanRecord record) async {
    final db = await database;
    await db.transaction((txn) async {
      await txn.insert('scans', record.toMap(),
          conflictAlgorithm: ConflictAlgorithm.ignore);
      await txn.update('scans', record.toMap(),
          where: 'localId = ?', whereArgs: [record.localId]);
    });
  }

  Future<ScanRecord?> scanById(String localId) async {
    final db = await database;
    final rows = await db.query('scans',
        where: 'localId = ?', whereArgs: [localId], limit: 1);
    return rows.isEmpty ? null : ScanRecord.fromMap(rows.first);
  }

  Future<void> updateResolvedScans(List<ScanRecord> records) async {
    if (records.isEmpty) return;
    final db = await database;
    await db.transaction((txn) async {
      for (final record in records) {
        await txn.update('scans', record.toMap(),
            where: 'localId = ?', whereArgs: [record.localId]);
      }
    });
  }

  Future<List<ScanRecord>> pendingScans(
      {int limit = 200, bool includeFailed = false}) async {
    final db = await database;
    final rows = await db.query(
      'scans',
      where: includeFailed
          ? "(status = ? OR (status = ? AND COALESCE(serverSyncId, '') = '')) AND scanType != ?"
          : 'status = ? AND scanType != ?',
      whereArgs: includeFailed
          ? ['Pending', 'Failed', 'VERIFICATION']
          : ['Pending', 'VERIFICATION'],
      orderBy: 'createdAt ASC',
      limit: limit,
    );
    return rows.map(ScanRecord.fromMap).toList();
  }

  Future<List<ScanRecord>> lastScans({int limit = 10}) async {
    final db = await database;
    final rows = await db.query('scans',
        where: 'scanType != ?',
        whereArgs: ['VERIFICATION'],
        orderBy: 'createdAt DESC',
        limit: limit);
    return rows.map(ScanRecord.fromMap).toList();
  }

  Future<List<ScanRecord>> pendingCorrections({
    int limit = 5,
    bool includeFailed = false,
  }) async {
    final db = await database;
    final rows = await db.query(
      'scans',
      where: includeFailed
          ? 'hasPendingCorrection = 1 AND status IN (?, ?)'
          : 'hasPendingCorrection = 1 AND status = ?',
      whereArgs: includeFailed
          ? ['Correction Pending', 'Failed']
          : ['Correction Pending'],
      orderBy: includeFailed
          ? "CASE WHEN status = 'Failed' THEN 0 ELSE 1 END, createdAt ASC"
          : 'createdAt ASC',
      limit: limit,
    );
    return rows.map(ScanRecord.fromMap).toList();
  }

  Future<int> countByStatus(String status) async {
    final db = await database;
    final result = Sqflite.firstIntValue(await db.rawQuery(
        'SELECT COUNT(*) FROM scans WHERE status = ? AND scanType != ?',
        [status, 'VERIFICATION']));
    return result ?? 0;
  }

  Future<bool> hasRecentDuplicate({
    required String rawValue,
    required String scanType,
    required String dealerCode,
    required String auditId,
    required String userId,
    required DateTime since,
  }) async {
    final db = await database;
    final rows = await db.query(
      'scans',
      columns: ['localId'],
      where:
          'rawValue = ? AND scanType = ? AND dealerCode = ? AND auditId = ? AND userId = ? AND createdAt >= ?',
      whereArgs: [
        rawValue,
        scanType,
        dealerCode,
        auditId,
        userId,
        since.toIso8601String()
      ],
      limit: 1,
    );
    return rows.isNotEmpty;
  }

  Future<ScanRecord?> latestMatchingScan({
    required String rawValue,
    required String scanType,
    required String dealerCode,
    required String auditId,
    required String userId,
  }) async {
    final db = await database;
    final rows = await db.query(
      'scans',
      where:
          'rawValue = ? AND scanType = ? AND dealerCode = ? AND auditId = ? AND userId = ? AND status = ?',
      // A Pending/Failed row only exists on this phone.  It must not be used
      // as proof that the part is already in the central inventory.
      whereArgs: [rawValue, scanType, dealerCode, auditId, userId, 'Synced'],
      orderBy: 'createdAt DESC, localId DESC',
      limit: 1,
    );
    if (rows.isEmpty) return null;
    return ScanRecord.fromMap(rows.first);
  }

  Future<String> exportJson() async {
    final db = await database;
    final rows = await db.query('scans', orderBy: 'createdAt ASC');
    return const JsonEncoder.withIndent('  ').convert(rows);
  }
}
