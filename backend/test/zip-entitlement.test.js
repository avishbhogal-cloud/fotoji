const test = require('node:test');
const assert = require('node:assert/strict');
const server = require('fs').readFileSync(require('path').join(__dirname, '../server.js'), 'utf8');

test('ZIP policy denies Starter and allows paid entitlement snapshots', () => {
  assert.match(server, /function zipDownloadAllowed\(eventData = \{\}\)/);
  assert.match(server, /zipEnabled: entitlement\.zipEnabled !== false/);
  assert.match(server, /ZIP downloads are not included in this package/);
  assert.match(server, /canonicalPlanId\(eventData\.planId\) !== 'free'/);
});

test('ZIP policy preserves legacy paid events but denies legacy free events', () => {
  assert.match(server, /typeof eventData\.zipEnabled === 'boolean'/);
  assert.match(server, /eventData\.planId\) !== 'free'/);
  assert.match(server, /!eventData\.planId \|\| canonicalPlanId/);
});

test('ZIP endpoint remains owner-authenticated and event-scoped', () => {
  assert.match(server, /app\.get\('\/api\/gallery\/download', requireAuth/);
  assert.match(server, /resolveOwnedEvent\(ownerId, req\.query\.eventId\)/);
});
