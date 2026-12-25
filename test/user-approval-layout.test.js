const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');

const html = fs.readFileSync('public/Daksh.html', 'utf8');
const ui = fs.readFileSync('public/ui.js', 'utf8');
const css = fs.readFileSync('public/style.css', 'utf8');

test('User name and user ID have distinct fixed columns and logout remains in Actions', () => {
  assert.match(html, /<col class="user-col-name"><col class="user-col-id">/);
  assert.match(ui, /<td class="user-name-cell user-sticky-name">/);
  assert.match(ui, /<td class="user-id-cell user-sticky-id">/);
  assert.match(ui, /<td class="user-actions-cell user-sticky-actions">\s*<div class="user-actions-content">\s*<button class="btn danger forceLogoutUserBtn/);
  assert.match(css, /\.user-management-table \{[^}]*table-layout:fixed/s);
  assert.match(css, /\.user-management-table \.user-sticky-id \{ left:185px; \}/);
});

test('User action popovers are positioned beside their row and constrained to the viewport', () => {
  assert.match(ui, /positionUserActionsMenu\(menuToggle\)/);
  assert.match(ui, /menu\.showPopover\(\)/);
  assert.match(ui, /window\.innerWidth - width - 8/);
  assert.match(ui, /anchor\.top - height - 6/);
  assert.match(css, /\.user-row-actions-menu:popover-open \{ position:fixed; \}/);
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
