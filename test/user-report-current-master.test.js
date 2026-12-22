const assert = require('node:assert/strict');
const { test } = require('node:test');
const reports = require('../routes/reports');
const User = require('../models/User');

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

test('User & Dealer Wise lookup matches UUID user IDs against current users', async () => {
  const previousFind = User.find;
  let query;
  User.find = (filter) => {
    query = filter;
    return { select() { return this; }, lean: async () => [{
      _id: '970236e4-34bc-469c-b34b-de4a4e92f215', username: 'CURRENT-ID', name: 'CURRENT NAME'
    }] };
  };
  try {
    const rows = await reports.refreshUserDealerWiseIdentity([{
      userId: '970236e4-34bc-469c-b34b-de4a4e92f215', userName: 'OLD NAME', scanCount: 8
    }]);
    assert.ok(query.$or.some((clause) => clause._id?.$in?.includes('970236e4-34bc-469c-b34b-de4a4e92f215')));
    assert.equal(rows[0].userName, 'CURRENT NAME');
    assert.equal(rows[0].userId, 'CURRENT-ID');
    assert.equal(rows[0].scanCount, 8);
  } finally {
    User.find = previousFind;
  }
});
