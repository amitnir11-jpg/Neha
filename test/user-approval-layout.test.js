const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');

const html = fs.readFileSync('public/Daksh.html', 'utf8');
const ui = fs.readFileSync('public/ui.js', 'utf8');
const css = fs.readFileSync('public/style.css', 'utf8');

test('User name, ID and email remain separate and Actions contains active-session logout', () => {
  assert.match(html, /<col class="user-col-name"><col class="user-col-id">/);
  assert.match(ui, /<td class="user-name-cell user-sticky-name">/);
  assert.match(ui, /<td class="user-id-cell user-sticky-id">/);
  assert.match(html, /<th>Registered Email<\/th><th>Role<\/th><th>Dealer Access<\/th><th>Approval<\/th>/);
  assert.match(ui, /<button class="user-force-logout-icon"[^>]*\$\{canEndSession && session\.status === 'Active' \? '' : 'disabled'\}/);
  assert.match(ui, /data-user-action="dealer-access">Manage Dealer Access/);
  assert.match(css, /\.user-management-table \{[^}]*table-layout:fixed/s);
  assert.match(html, /<th>Login Time \/ Last Activity<\/th>/);
  const userTable = html.match(/<table class="user-management-table">([\s\S]*?)<\/table>/)?.[1] || '';
  assert.equal((userTable.match(/<th(?:\s[^>]*)?>/g) || []).length, 11);
  assert.doesNotMatch(userTable, /<th>Device<\/th>/);
});

test('Summary cards, aligned filters and refresh behavior match the approved workspace', () => {
  assert.equal((html.match(/class="user-summary-card/g) || []).length, 4);
  assert.match(html, /id="userSummarySessions"/);
  assert.match(html, /id="clearUserFiltersBtn"/);
  assert.match(ui, /userSearchTimer = setTimeout\(\(\) => \{ userListPage = 1; renderUsers\(\); \}, 250\)/);
  assert.match(ui, /if \(userLoadPromise\)/);
  assert.match(ui, /loadUsers\(\{ force: true \}\)/);
});

test('User action menus are moved out of table overflow and positioned beside their row', () => {
  assert.match(ui, /positionUserActionsMenu\(menuToggle\)/);
  assert.match(ui, /document\.body\.appendChild\(menu\)/);
  assert.match(ui, /window\.innerWidth - width - 8/);
  assert.match(ui, /anchor\.top - height - 6/);
  assert.match(ui, /document\.addEventListener\('pointerdown'/);
  assert.match(ui, /event\.key !== 'Escape'/);
  assert.match(css, /\.user-row-actions-menu\[hidden\] \{ display:none !important; \}/);
  assert.match(css, /user-sticky-id \{ left:185px; \}/);
  assert.match(ui, /syncUserStickyOffsets\(\)/);
});

test('Create and Edit use centered compact dialogs and retain blank credential reset fields', () => {
  assert.match(html, /id="createUserModal" class="modal hidden"/);
  assert.match(html, /id="editUserModal" class="modal hidden"/);
  assert.match(html, /name="password" type="password" autocomplete="new-password"><\/label>/);
  assert.match(html, /name="pin" type="password" inputmode="numeric" maxlength="4" pattern="\[0-9\]\{4\}"><\/label>/);
  assert.match(ui, /form\.elements\.password\.value = ''/);
  assert.match(ui, /form\.elements\.pin\.value = ''/);
  assert.match(ui, /openCreateUserModalBtn/);
  assert.match(css, /\.user-edit-card \{ width:min\(560px,96vw\)/);
});
