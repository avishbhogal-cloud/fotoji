const assert = require('node:assert/strict');
const { test } = require('node:test');
const { migrateLegacyEvents } = require('../scripts/migrate-legacy-events');

function fakeDatabase(seed) {
  const data = Object.fromEntries(Object.entries(seed).map(([name, values]) => [name, new Map(Object.entries(values))]));
  function collection(name) {
    if (!data[name]) data[name] = new Map();
    const makeDoc = id => ({
      id,
      async get() { const value = data[name].get(id); return { exists: value !== undefined, data: () => value }; },
      async create(value) { if (data[name].has(id)) throw new Error('already exists'); data[name].set(id, value); },
      async update(value) { data[name].set(id, { ...data[name].get(id), ...value }); },
      async set(value, options) { data[name].set(id, options?.merge ? { ...data[name].get(id), ...value } : value); }
    });
    const snapshot = entries => ({
      size: entries.length,
      docs: entries.map(([id, value]) => ({ id, data: () => value, ref: makeDoc(id) }))
    });
    return {
      doc: makeDoc,
      async get() { return snapshot([...data[name].entries()]); },
      where(field, operator, expected) {
        assert.equal(operator, '==');
        return { get: async () => snapshot([...data[name].entries()].filter(([, value]) => value[field] === expected)) };
      }
    };
  }
  return { collection, data };
}

test('legacy migration is dry-run by default, reconciles related records, and is idempotent', async () => {
  const db = fakeDatabase({
    users: { owner1: { event_name: 'Legacy Gallery', photos_limit: 20, plan: 'basic' } },
    uploads: { photo1: { userId: 'owner1', publicId: 'folder/photo1' } },
    guest_upload_invites: { invite1: { ownerId: 'owner1', tokenHash: 'hash' } },
    pending_uploads: { pending1: { ownerId: 'owner1', status: 'pending' } },
    events: {}
  });
  const logger = { log() {} };

  const dryRun = await migrateLegacyEvents(db, { logger });
  assert.equal(dryRun.mode, 'dry-run');
  assert.equal(dryRun.eventsToCreate, 1);
  assert.equal(db.data.events.size, 0);
  assert.equal(db.data.uploads.get('photo1').eventId, undefined);

  const applied = await migrateLegacyEvents(db, { apply: true, logger });
  assert.equal(applied.changesApplied, 5);
  assert.equal(db.data.events.get('legacy_owner1').ownerId, 'owner1');
  assert.equal(db.data.events.get('legacy_owner1').uploadCount, 1);
  assert.equal(db.data.uploads.get('photo1').eventId, 'legacy_owner1');
  assert.equal(db.data.guest_upload_invites.get('invite1').eventId, 'legacy_owner1');
  assert.equal(db.data.pending_uploads.get('pending1').eventId, 'legacy_owner1');
  assert.equal(db.data.users.get('owner1').defaultEventId, 'legacy_owner1');

  const repeated = await migrateLegacyEvents(db, { apply: true, logger });
  assert.equal(repeated.eventsToCreate, 0);
  assert.equal(repeated.changesApplied, 0);
});

test('migration reconciles an existing event counter without deleting source fields', async () => {
  const db = fakeDatabase({
    users: { owner1: { event_name: 'Legacy Gallery', photos_limit: 5, defaultEventId: 'legacy_owner1' } },
    uploads: { photo1: { userId: 'owner1', eventId: 'legacy_owner1' } },
    guest_upload_invites: {}, pending_uploads: {},
    events: { legacy_owner1: { ownerId: 'owner1', uploadCount: 99 } }
  });
  const result = await migrateLegacyEvents(db, { apply: true, logger: { log() {} } });
  assert.equal(result.counterMismatches, 1);
  assert.equal(db.data.events.get('legacy_owner1').uploadCount, 1);
  assert.equal(db.data.users.get('owner1').event_name, 'Legacy Gallery');
});
