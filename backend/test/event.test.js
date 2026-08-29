const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const dashboard = fs.readFileSync(path.join(__dirname, '../../frontend/dashboard.html'), 'utf8');
const upload = fs.readFileSync(path.join(__dirname, '../../frontend/upload.html'), 'utf8');
const rules = fs.readFileSync(path.join(__dirname, '../../frontend/firestore.rules'), 'utf8');
const migration = fs.readFileSync(path.join(__dirname, '../scripts/migrate-legacy-events.js'), 'utf8');

test('multi-event routes authorize owners and bind event-scoped records', () => {
  assert.match(server, /app\.post\('\/api\/events', requireAuth/);
  assert.match(server, /eventDoc\.data\(\)\.ownerId !== ownerId/);
  assert.match(server, /eventId: event\.id/);
  assert.match(server, /where\('eventId', '==', event\.id\)/);
  assert.match(server, /events-in\/\$\{ownerId\}\/\$\{event\.id\}/);
});

test('owner UI selects an event for management and upload', () => {
  assert.match(dashboard, /api\/events/);
  assert.match(dashboard, /dashboard\.html\?event=/);
  assert.match(dashboard, /collection\('events'\).*onSnapshot/s);
  assert.match(upload, /ownerEventId/);
  assert.match(upload, /eventId: ownerEventId/);
});

test('proposed rules deny client mutations and all guest server collections', () => {
  assert.match(rules, /match \/events\/\{eventId\}/);
  assert.match(rules, /allow write: if false/);
  for (const collection of ['guest_upload_invites', 'pending_uploads', 'event_entitlements', 'checkouts', 'payments']) {
    assert.match(rules, new RegExp(`match /${collection.replace('_', '\\_')}`.replace('\\_', '_')));
  }
});

test('legacy migration is dry-run by default, idempotent and non-destructive', () => {
  assert.match(migration, /const apply = process\.argv\.includes\('--apply'\)/);
  assert.match(migration, /if \(!existing\.exists\)/);
  assert.match(migration, /if \(uploadDoc\.data\(\)\.eventId\) continue/);
  assert.doesNotMatch(migration, /\.delete\(/);
});
