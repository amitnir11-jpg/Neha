const assert = require('node:assert/strict');
const { test } = require('node:test');
const reports = require('../routes/reports');

test('User & Dealer Wise report uses current master user name and ID', () => {
  const rows = reports.applyCurrentUserDetails([{
    dealerCode: '10720', userName: 'OLD NAME', userId: '507f1f77bcf86cd799439011', scanCount: 5
  }], [{
    _id: '507f1f77bcf86cd799439011', username: 'NEWID', name: 'NEW NAME', email: 'new@example.com'
  }]);
  assert.equal(rows[0].userName, 'NEW NAME');
  assert.equal(rows[0].userId, 'NEWID');
  assert.equal(rows[0].scanCount, 5);
});
