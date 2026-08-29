const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, beforeEach, test } = require('node:test');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, getDoc, getDocs, collection, query, setDoc, where } = require('firebase/firestore');

let environment;
const projectId = 'demo-fotoji';

before(async () => {
  environment = await initializeTestEnvironment({
    projectId,
    firestore: { rules: fs.readFileSync(path.join(__dirname, '../../frontend/firestore.rules'), 'utf8') }
  });
});

beforeEach(async () => {
  await environment.clearFirestore();
  await environment.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    await setDoc(doc(db, 'users/owner-1'), { email: 'owner@example.test', isAdmin: false });
    await setDoc(doc(db, 'users/owner-2'), { email: 'other@example.test' });
    await setDoc(doc(db, 'events/event-1'), { ownerId: 'owner-1', name: 'Owned' });
    await setDoc(doc(db, 'events/event-2'), { ownerId: 'owner-2', name: 'Foreign' });
    await setDoc(doc(db, 'events/legacy_owner-1'), { ownerId: 'owner-1', name: 'Migrated legacy' });
    await setDoc(doc(db, 'uploads/upload-1'), { eventId: 'event-1', userId: 'owner-1' });
    await setDoc(doc(db, 'uploads/upload-2'), { eventId: 'event-2', userId: 'owner-2' });
    await setDoc(doc(db, 'uploads/legacy-upload'), { eventId: 'legacy_owner-1', userId: 'owner-1' });
    await setDoc(doc(db, 'uploads/orphan-upload'), { eventId: 'missing-event', userId: 'owner-1' });
    for (const name of ['guest_upload_invites', 'pending_uploads', 'event_entitlements', 'checkouts', 'payments']) {
      await setDoc(doc(db, `${name}/private-1`), { ownerId: 'owner-1' });
    }
  });
});

after(async () => environment?.cleanup());

test('unauthenticated and guest clients cannot read protected data', async () => {
  const db = environment.unauthenticatedContext().firestore();
  await assertFails(getDoc(doc(db, 'users/owner-1')));
  await assertFails(getDoc(doc(db, 'events/event-1')));
  await assertFails(getDoc(doc(db, 'uploads/upload-1')));
});

test('owner can read only own user and own events, including queries', async () => {
  const db = environment.authenticatedContext('owner-1').firestore();
  await assertSucceeds(getDoc(doc(db, 'users/owner-1')));
  await assertFails(getDoc(doc(db, 'users/owner-2')));
  await assertSucceeds(getDoc(doc(db, 'events/event-1')));
  await assertFails(getDoc(doc(db, 'events/event-2')));
  const result = await assertSucceeds(getDocs(query(collection(db, 'events'), where('ownerId', '==', 'owner-1'))));
  assert.equal(result.size, 2);
});

test('owner upload access is derived from the event owner and missing events grant nothing', async () => {
  const db = environment.authenticatedContext('owner-1').firestore();
  await assertSucceeds(getDoc(doc(db, 'uploads/upload-1')));
  await assertFails(getDoc(doc(db, 'uploads/upload-2')));
  await assertFails(getDoc(doc(db, 'uploads/orphan-upload')));
  const result = await assertSucceeds(getDocs(query(collection(db, 'uploads'), where('eventId', '==', 'event-1'))));
  assert.equal(result.size, 1);
});

test('migrated legacy events and eventId upload queries use the normal rules path', async () => {
  const db = environment.authenticatedContext('owner-1').firestore();
  await assertSucceeds(getDoc(doc(db, 'events/legacy_owner-1')));
  const result = await assertSucceeds(getDocs(query(collection(db, 'uploads'), where('eventId', '==', 'legacy_owner-1'))));
  assert.equal(result.size, 1);
});

test('all protected domain writes are server-only and clients cannot assign admin', async () => {
  const db = environment.authenticatedContext('owner-1').firestore();
  await assertFails(setDoc(doc(db, 'users/owner-1'), { isAdmin: true }, { merge: true }));
  await assertFails(setDoc(doc(db, 'events/new-event'), { ownerId: 'owner-1' }));
  await assertFails(setDoc(doc(db, 'uploads/new-upload'), { eventId: 'event-1' }));
});

test('server-only collections cannot be read directly by authenticated clients', async () => {
  const db = environment.authenticatedContext('owner-1').firestore();
  for (const name of ['guest_upload_invites', 'pending_uploads', 'event_entitlements', 'checkouts', 'payments']) {
    await assertFails(getDoc(doc(db, `${name}/private-1`)));
  }
});
