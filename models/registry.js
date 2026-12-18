const { createModel } = require('./prismaModel');
const { cleanText, normalizePartNumber } = require('../utils/normalize');
const { canonicalizePartCategory } = require('../utils/categoryResolver');
const { globalUpiKey, rawUpiHash } = require('../utils/scanDuplicatePolicy');
const { activeInventoryValue, movementTypeValue, remainingQtyValue, upiCodeValue } = require('../utils/inventoryMovementState');

function trim(value) {
  return String(value || '').trim();
}

function upper(value) {
  return trim(value).toUpperCase();
}

function lower(value) {
  return trim(value).toLowerCase();
}

function syncAliases(data, pairs) {
  pairs.forEach(([left, right]) => {
    if ((data[left] === undefined || data[left] === null || data[left] === '') && data[right] !== undefined && data[right] !== null && data[right] !== '') data[left] = data[right];
    if ((data[right] === undefined || data[right] === null || data[right] === '') && data[left] !== undefined && data[left] !== null && data[left] !== '') data[right] = data[left];
  });
}

function uppercaseFields(data, fields) {
  fields.forEach((field) => {
    if (data[field] !== undefined && data[field] !== null && data[field] !== '') data[field] = upper(data[field]);
  });
}

function numberValue(value, fallback = 0) {
  const parsed = Number(String(value === undefined || value === null || value === '' ? fallback : value).replace(/,/g, '').trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

function lowercaseFields(data, fields) {
  fields.forEach((field) => {
    if (data[field] !== undefined && data[field] !== null && data[field] !== '') data[field] = lower(data[field]);
  });
}

function prepareUser(data) {
  lowercaseFields(data, ['username', 'email']);
  syncAliases(data, [['active', 'isActive'], ['passwordHash', 'password'], ['pinHash', 'pin']]);
  const legacyRole = String(data.role || '').trim().toLowerCase();
  data.role = {
    super_admin: 'super_admin',
    admin: 'admin',
    audit_user: 'audit_user',
    mobile_user: 'mobile_user',
    staff: 'audit_user',
    supervisor: 'audit_user',
    scanner: 'audit_user',
    outward_counter: 'audit_user'
  }[legacyRole] || 'audit_user';
  if (!data.name) data.name = data.role === 'admin' ? 'Admin' : data.role === 'mobile_user' ? 'Mobile User' : 'Audit User';
  if (data.active === undefined) data.active = true;
  if (data.isActive === undefined) data.isActive = data.active !== false;
  if (data.approved === undefined) data.approved = false;
  if (!data.permissions) {
    data.permissions = {
      canScanInward: true,
      canScanOutward: true,
      canScanFitted: true,
      canScanDamage: true,
      canVerifyParts: true,
      canViewReports: true,
      canDeleteScanData: false,
      canExportExcel: false,
      canManageUsers: false
    };
  }
}

function prepareScanAuditLog(data) {
  uppercaseFields(data, ['action', 'dealerCode', 'partNumber', 'performedByRole']);
  if (!data.action) data.action = 'UPDATE';
  if (!data.reason) data.reason = 'Other';
  if (!data.timestamp) data.timestamp = new Date();
}

function prepareAuditCountEvent(data) {
  uppercaseFields(data, ['dealerCode', 'partNumber', 'binLocation', 'eventType', 'countMode', 'userRole']);
  const partNumber = normalizePartNumber(data.partNumber || '');
  if (partNumber) data.partNumber = partNumber;
  data.quantity = numberValue(data.quantity, 0);
  data.dlcSnapshot = numberValue(data.dlcSnapshot, 0);
  if (!data.timestamp) data.timestamp = new Date();
}

function prepareDealer(data) {
  uppercaseFields(data, ['dealerName', 'dealerCode', 'brand', 'location', 'auditName', 'auditorName', 'generalManager', 'spmName', 'currentAuditId']);
  lowercaseFields(data, ['auditorUsername']);
  if (data.active === undefined) data.active = true;
}

function prepareAudit(data) {
  uppercaseFields(data, ['dealerName', 'dealerCode', 'brand', 'location', 'auditName', 'auditorName', 'generalManager', 'spmName']);
  lowercaseFields(data, ['auditorUsername']);
  if (!data.status) data.status = 'IN_PROGRESS';
  if (!data.auditStatus) data.auditStatus = 'IN_PROGRESS';
}

function prepareBin(data) {
  uppercaseFields(data, ['binCode', 'dealerCode']);
  if (!data.binName && data.binCode) data.binName = data.binCode;
  if (data.active === undefined) data.active = true;
}

function prepareMasterPart(data) {
  syncAliases(data, [['partNumber', 'partNo'], ['partDescription', 'partName'], ['productCategory', 'category'], ['manufacturingYear', 'year'], ['binLocation', 'bin'], ['qty', 'quantity']]);
  const partNo = normalizePartNumber(data.normalizedPartNumber || data.partNumber || data.partNo || '');
  if (partNo) {
    data.partNo = partNo;
    data.partNumber = partNo;
    data.normalizedPartNumber = partNo;
  }
  const category = canonicalizePartCategory(data.productCategory || data.category || '');
  if (category) {
    data.category = category;
    data.productCategory = category;
  }
  if (!data.openingStockQty && (data.quantity || data.qty)) data.openingStockQty = data.quantity || data.qty;
  uppercaseFields(data, ['dealerCode']);
  if (data.activeStatus === undefined) data.activeStatus = true;
}

function prepareMasterCatalogue(data) {
  const partNo = normalizePartNumber(data.normalizedPartNumber || data.partNumber || '');
  if (partNo) {
    data.partNumber = partNo;
    data.normalizedPartNumber = partNo;
  }
  const category = canonicalizePartCategory(data.productCategory || data.category || '');
  if (category) {
    data.category = category;
    data.productCategory = category;
  }
  [
    'partDescription',
    'activeFlag',
    'productCategory',
    'productGroup',
    'model',
    'year',
    'manufacturingYear',
    'productType',
    'superceededBy',
    'partGroup',
    'partSubGroup',
    'gstCategory',
    'splitFlag'
  ].forEach((field) => {
    if (data[field] !== undefined && data[field] !== null) data[field] = cleanText(data[field]).toUpperCase();
  });
  if (data.moq !== undefined && data.moq !== null && data.moq !== '') {
    const moq = Number(String(data.moq).replace(/,/g, ''));
    if (Number.isFinite(moq)) data.moq = moq;
  }
  syncAliases(data, [['manufacturingYear', 'year']]);
  if (data.activeStatus === undefined) data.activeStatus = true;
  if (!data.uploadedAt) data.uploadedAt = new Date();
}

function preparePartPriceHistory(data) {
  const partNo = normalizePartNumber(data.normalizedPartNumber || data.partNumber || '');
  if (partNo) {
    data.partNumber = partNo;
    data.normalizedPartNumber = partNo;
  }
  const effectiveTo = data.effectiveTo ? new Date(data.effectiveTo) : null;
  data.isCurrentPrice = !effectiveTo || (!Number.isNaN(effectiveTo.getTime()) && effectiveTo >= new Date());
  if (!data.uploadedAt) data.uploadedAt = new Date();
}

function prepareInventory(data) {
  syncAliases(data, [
    ['uniqueScanId', 'scanId'],
    ['partNumber', 'part'],
    ['partDescription', 'partName'],
    ['productCategory', 'category'],
    ['manufacturingYear', 'year'],
    ['timestamp', 'scanTime'],
    ['upiNo', 'upiId'],
    ['upiCode', 'upiNo']
  ]);
  if (!data.uniqueScanId) data.uniqueScanId = data.scanId || cryptoRandom();
  if (!data.scanId) data.scanId = data.uniqueScanId;
  const partNo = normalizePartNumber(data.normalizedPartNumber || data.partNumber || data.part || '');
  if (partNo) {
    data.normalizedPartNumber = partNo;
    data.partNumber = partNo;
    data.part = partNo;
  }
  const category = canonicalizePartCategory(data.productCategory || data.category || '');
  if (category) {
    data.category = category;
    data.productCategory = category;
  }
  uppercaseFields(data, [
    'productGroup',
    'productType',
    'superceededBy',
    'partGroup',
    'partSubGroup',
    'gstCategory',
    'bin',
    'binLocation',
    'stockDeductedFromBin',
    'regdNo',
    'jobCardNo',
    'fittedLocation',
    'status',
    'dealerCode',
    'dealerName',
    'staffName',
    'scanType',
    'type'
  ]);
  const canonicalType = movementTypeValue(data);
  if (canonicalType) {
    data.scanType = canonicalType;
    data.type = canonicalType;
    data.movementType = canonicalType;
  }
  data.masterMatch = Boolean(data.masterMatch || data.isMasterMatched);
  data.isMasterMatched = Boolean(data.isMasterMatched || data.masterMatch);
  data.masterFound = Boolean(data.masterFound || data.masterMatch || data.isMasterMatched);
  data.movementType = canonicalType;
  data.upiCode = upiCodeValue(data);
  if (data.isDeleted === undefined) data.isDeleted = false;
  data.remainingQty = remainingQtyValue(data);
  data.activeInventory = activeInventoryValue(data);
  if (!data.timestamp) data.timestamp = new Date();
  if (!data.scanTime) data.scanTime = data.timestamp;
  if (!data.serverReceivedAt) data.serverReceivedAt = new Date();
  if (!data.rawUpi && (data.rawScan || data.rawScanString)) data.rawUpi = data.rawScan || data.rawScanString;
  if (!data.rawBarcode && (data.rawScan || data.rawScanString)) data.rawBarcode = data.rawScan || data.rawScanString;
  if (!data.rawQR && (data.rawScan || data.rawScanString)) data.rawQR = data.rawScan || data.rawScanString;
  if (!data.rawUpiHash) data.rawUpiHash = rawUpiHash(data);
  if (!data.globalUpiKey) data.globalUpiKey = globalUpiKey(data);
  if (!data.scanStatus) data.scanStatus = 'ACCEPTED';
  if (!data.syncStatus) data.syncStatus = 'pending';
  if (data.synced === undefined) data.synced = false;
  if (data.isSynced === undefined) data.isSynced = false;
}

function preparePartBinLocation(data) {
  syncAliases(data, [
    ['partNumber', 'part'],
    ['normalizedPartNumber', 'partNumber'],
    ['binLocation', 'bin']
  ]);
  const partNo = normalizePartNumber(data.normalizedPartNumber || data.partNumber || data.part || '');
  if (partNo) {
    data.partNumber = partNo;
    data.normalizedPartNumber = partNo;
  }
  uppercaseFields(data, ['dealerCode', 'auditId', 'partNumber', 'normalizedPartNumber', 'binLocation', 'locationType']);
  data.locationType = upper(data.locationType || 'SECONDARY') === 'PRIMARY' ? 'PRIMARY' : 'SECONDARY';
  data.quantity = numberValue(data.quantity, 0);
  if (!data.createdDate) data.createdDate = new Date();
  if (!data.createdAt) data.createdAt = data.createdDate;
  if (!data.updatedAt) data.updatedAt = new Date();
}

function cryptoRandom() {
  return require('crypto').randomUUID();
}

function prepareDevice(data) {
  if (!data.deviceName) data.deviceName = 'Scanner Device';
  if (!data.deviceType) data.deviceType = 'unknown';
  if (!data.connectionMethod) data.connectionMethod = 'unknown';
  if (!data.status) data.status = 'online';
  if (!data.lastSeen) data.lastSeen = new Date();
  if (data.approved === undefined) data.approved = true;
  uppercaseFields(data, ['dealerCode', 'lastScanPartNumber']);
  lowercaseFields(data, ['role']);
}

function prepareCommonLog(data) {
  uppercaseFields(data, ['dealerCode', 'auditId', 'partNumber', 'normalizedPartNumber', 'bin', 'binLocation', 'scanType', 'type', 'status']);
  if (!data.timestamp && !data.time && !data.dateTime) data.timestamp = new Date();
}

function prepareQuotation(data) {
  uppercaseFields(data, ['dealerCode', 'quotationNumber', 'status']);
  if (!data.status) data.status = 'DRAFT';
  if (!data.currency) data.currency = 'INR';
  if (!data.issueDate) data.issueDate = new Date();
  if (!data.createdAt) data.createdAt = new Date();
  if (!data.updatedAt) data.updatedAt = new Date();
}

function model(name, delegate, tableName, extra = {}) {
  return createModel({ name, delegate, tableName, ...extra });
}

const inventoryIndexes = [
  [{ partNumber: 1 }, { name: 'inventory_part_number_idx' }],
  [{ dealerCode: 1 }, { name: 'inventory_dealer_code_idx' }],
  [{ auditId: 1 }, { name: 'inventory_audit_id_idx' }],
  [{ activeInventory: 1 }, { name: 'inventory_active_inventory_idx' }],
  [{ deletedAt: 1 }, { name: 'inventory_deleted_at_idx' }],
  [{ scanStatus: 1 }, { name: 'inventory_scan_status_idx' }],
  [{ upiCode: 1 }, { name: 'inventory_upi_code_idx' }],
  [{ globalUpiKey: 1 }, { name: 'inventory_global_upi_key_idx' }],
  [{ dealerCode: 1, auditId: 1, upiCode: 1, movementType: 1, activeInventory: 1 }, { name: 'inventory_active_upi_lookup_idx' }],
  [{ dealerCode: 1, auditId: 1, upiNo: 1 }, { name: 'inventory_upi_scope_lookup_idx' }],
  [{ dealerCode: 1, auditId: 1, partNumber: 1 }, { name: 'scan_part_scope_lookup' }],
  [{ dealerCode: 1, auditId: 1, partNumber: 1, binLocation: 1 }, { name: 'inventory_dealer_audit_part_bin_idx' }],
  [{ dealerCode: 1, auditId: 1, timestamp: -1, createdAt: -1 }, { name: 'scan_history_scope_time' }]
];

const scanIndexes = [
  [{ partNumber: 1 }, { name: 'scan_part_number_idx' }],
  [{ dealerCode: 1 }, { name: 'scan_dealer_code_idx' }],
  [{ auditId: 1 }, { name: 'scan_audit_id_idx' }],
  [{ activeInventory: 1 }, { name: 'scan_active_inventory_idx' }],
  [{ deletedAt: 1 }, { name: 'scan_deleted_at_idx' }],
  [{ scanStatus: 1 }, { name: 'scan_scan_status_idx' }],
  [{ upiCode: 1 }, { name: 'scan_upi_code_idx' }],
  [{ dealerCode: 1, auditId: 1, upiCode: 1, movementType: 1, activeInventory: 1 }, { name: 'scan_active_upi_lookup_idx' }],
  [{ dealerCode: 1, auditId: 1, partNumber: 1 }, { name: 'scan_part_scope_lookup' }],
  [{ dealerCode: 1, auditId: 1, partNumber: 1, binLocation: 1 }, { name: 'scan_dealer_audit_part_bin_idx' }]
];

module.exports = {
  Audit: model('Audit', 'audit', 'audits', { prepare: prepareAudit }),
  AuditCountEvent: model('AuditCountEvent', 'auditCountEvent', 'audit_count_events', { prepare: prepareAuditCountEvent }),
  AuditLog: model('AuditLog', 'auditLog', 'auditlogs', { prepare: prepareCommonLog }),
  AuthenticationRecoveryChallenge: model('AuthenticationRecoveryChallenge', 'authenticationRecoveryChallenge', 'authentication_recovery_challenges'),
  RecoverySettings: model('RecoverySettings', 'recoverySettings', 'recovery_settings'),
  AuditRestoreLog: model('AuditRestoreLog', 'auditRestoreLog', 'auditrestorelogs', { prepare: prepareCommonLog }),
  Bin: model('Bin', 'bin', 'bins', { prepare: prepareBin, indexes: [[{ binCode: 1, dealerCode: 1 }, { unique: true }]] }),
  BinLabelPrintLog: model('BinLabelPrintLog', 'binLabelPrintLog', 'binlabelprintlogs', { prepare: prepareCommonLog }),
  BinTransferHistory: model('BinTransferHistory', 'binTransferHistory', 'bintransferhistories', { prepare: prepareCommonLog }),
  BluetoothDevice: model('BluetoothDevice', 'bluetoothDevice', 'bluetoothdevices', { prepare: prepareDevice }),
  BluetoothScanLog: model('BluetoothScanLog', 'bluetoothScanLog', 'bluetoothscanlogs', { prepare: prepareCommonLog }),
  Dealer: model('Dealer', 'dealer', 'dealers', { prepare: prepareDealer }),
  DealerStock: model('DealerStock', 'dealerStock', 'dealer_stock_master', { prepare: prepareCommonLog }),
  DeletedScanLog: model('DeletedScanLog', 'deletedScanLog', 'deletedscanlogs', { prepare: prepareCommonLog }),
  Device: model('Device', 'device', 'devices', { prepare: prepareDevice }),
  DuplicateScanLog: model('DuplicateScanLog', 'duplicateScanLog', 'duplicatescanlogs', { prepare: prepareCommonLog }),
  FailedScan: model('FailedScan', 'failedScan', 'failedscans', { prepare: prepareCommonLog }),
  Inventory: model('Inventory', 'inventory', 'inventories', { prepare: prepareInventory, indexes: inventoryIndexes }),
  PartBinLocation: model('PartBinLocation', 'partBinLocation', 'part_bin_locations', {
    prepare: preparePartBinLocation,
    indexes: [
      [{ dealerCode: 1, auditId: 1, normalizedPartNumber: 1, binLocation: 1 }, { unique: true, name: 'part_bin_locations_unique_part_bin' }],
      [{ dealerCode: 1 }, { name: 'part_bin_locations_dealer_idx' }],
      [{ auditId: 1 }, { name: 'part_bin_locations_audit_idx' }],
      [{ normalizedPartNumber: 1 }, { name: 'part_bin_locations_part_idx' }],
      [{ binLocation: 1 }, { name: 'part_bin_locations_bin_idx' }],
      [{ locationType: 1 }, { name: 'part_bin_locations_location_type_idx' }]
    ]
  }),
  MasterCatalogue: model('MasterCatalogue', 'masterCatalogue', 'mastercatalogues', { prepare: prepareMasterCatalogue }),
  MasterPart: model('MasterPart', 'masterPart', 'masterparts', { prepare: prepareMasterPart }),
  OfflineQueue: model('OfflineQueue', 'offlineQueue', 'offlinequeues', { prepare: prepareCommonLog }),
  PasswordResetToken: model('PasswordResetToken', 'passwordResetToken', 'password_reset_tokens'),
  PartPriceHistory: model('PartPriceHistory', 'partPriceHistory', 'partpricehistories', { prepare: preparePartPriceHistory }),
  RejectedScan: model('RejectedScan', 'rejectedScan', 'rejectedscans', { prepare: prepareCommonLog }),
  ReportFilterSetting: model('ReportFilterSetting', 'reportFilterSetting', 'reportfiltersettings', { prepare: prepareCommonLog }),
  ReportSnapshot: model('ReportSnapshot', 'reportSnapshot', 'reportsnapshots', { prepare: prepareCommonLog }),
  Quotation: model('Quotation', 'quotation', 'quotations', { prepare: prepareQuotation }),
  Scan: model('Scan', 'scan', 'scans', { prepare: prepareInventory, indexes: scanIndexes }),
  ScanAuditLog: model('ScanAuditLog', 'scanAuditLog', 'scanauditlogs', { prepare: prepareScanAuditLog }),
  ScannerLog: model('ScannerLog', 'scannerLog', 'scannerlogs', { prepare: prepareCommonLog }),
  ScannerSession: model('ScannerSession', 'scannerSession', 'scannersessions', { prepare: prepareCommonLog }),
  Setting: model('Setting', 'setting', 'settings', { prepare: prepareCommonLog }),
  SyncLog: model('SyncLog', 'syncLog', 'synclogs', { prepare: prepareCommonLog }),
  User: model('User', 'user', 'users', { prepare: prepareUser }),
  UserDealerMapping: model('UserDealerMapping', 'userDealerMapping', 'userdealermappings', { prepare: prepareCommonLog }),
  VerificationLog: model('VerificationLog', 'verificationLog', 'verificationlogs', { prepare: prepareCommonLog })
};
