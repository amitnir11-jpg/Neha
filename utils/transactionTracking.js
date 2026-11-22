function scanSourceStamp(scan = {}) {
  const source = typeof scan.source === 'object' ? scan.source : {};
  const hint = [scan.entryMode, scan.scanMode, scan.scanSource, typeof scan.source === 'string' ? scan.source : '', source.entryMode, source.scanMode, source.source, source.scanSource].join(' ');
  if (/excel|import/i.test(hint) || /^EXCEL-/i.test(scan.uniqueScanId || scan.scanId || '')) return 'Excel Import';
  if (/manual/i.test(hint)) return 'Manual Entry';
  if (/mobile|android|camera/i.test(hint) || /^MOB-/i.test(scan.deviceId || '')) return 'Mobile Scan';
  if (/web|barcode|scanner|qr/i.test(hint) || /^WEB-/i.test(scan.deviceId || '')) return 'Web Scan';
  return 'Source not recorded';
}

function transactionTracking(scan = {}) {
  const timestamp = scan.transactionTimestamp || scan.serverReceivedAt || scan.timestamp || scan.scanTime || scan.createdAt;
  const date = timestamp ? new Date(timestamp) : null;
  const valid = date && Number.isFinite(date.getTime());
  return {
    transactionUserId: String(scan.transactionUserId || scan.userId || scan.createdBy || '').trim(),
    transactionUserName: String(scan.transactionUserName || scan.staffName || scan.userName || scan.loginId || '').trim(),
    scanSourceStamp: scan.scanSourceStamp || scanSourceStamp(scan),
    transactionTimestamp: valid ? date.toISOString() : null,
    transactionDate: valid ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' }).format(date) : '',
    transactionTime: valid ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(date) : ''
  };
}

function transactionTrail(scans = [], changes = []) {
  const records = [];
  scans.forEach(scan => {
    const id = String(scan.uniqueScanId || scan.scanId || scan._id || '');
    const edits = changes.filter(change => String(change.scanId || '') === id && change.oldData && change.newData)
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    const initial = edits.length ? edits[0].oldData : scan;
    records.push({ ...transactionTracking(initial), transactionId: id,
      movement: initial.scanType || initial.type || scan.scanType || scan.type || '',
      quantity: Math.abs(Number(initial.qty ?? initial.quantity ?? 0)),
      binLocation: initial.stockDeductedFromBin || initial.binLocation || initial.bin || '' });
    edits.forEach(edit => {
      const delta = Number(edit.newData.qty ?? edit.newData.quantity ?? 0) - Number(edit.oldData.qty ?? edit.oldData.quantity ?? 0);
      records.push({ ...transactionTracking({ ...edit,
        transactionUserId: edit.performedByUserId, transactionUserName: edit.performedByName || edit.performedByUsername,
        transactionTimestamp: edit.timestamp,
        scanSourceStamp: edit.scanSourceStamp || (/manual/i.test([edit.newData.source, edit.reason].join(' ')) ? 'Manual Entry' : 'Source not recorded')
      }), transactionId: String(edit.id || edit._id || ''), movement: delta ? 'QUANTITY ADJUSTMENT' : edit.action || 'UPDATE',
      quantity: delta, binLocation: edit.newData.stockDeductedFromBin || edit.newData.binLocation || edit.newData.bin || '', reason: edit.reason || '' });
    });
  });
  return records.sort((a, b) => String(a.transactionTimestamp || '').localeCompare(String(b.transactionTimestamp || '')));
}

module.exports = { scanSourceStamp, transactionTracking, transactionTrail };
