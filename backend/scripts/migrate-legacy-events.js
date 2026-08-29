'use strict';

const admin = require('firebase-admin');

if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error('FIREBASE_SERVICE_ACCOUNT is required. No default project credentials will be used.');
  process.exitCode = 1;
  return;
}

const apply = process.argv.includes('--apply');
const credentials = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({ credential: admin.credential.cert(credentials) });
const db = admin.firestore();

function legacyEventId(uid) { return `legacy_${uid}`; }

async function run() {
  const users = await db.collection('users').get();
  let proposedEvents = 0;
  let proposedUploads = 0;
  let skipped = 0;

  for (const userDoc of users.docs) {
    const user = userDoc.data();
    if (!user.event_name && user.photos_limit === undefined) continue;
    const eventId = legacyEventId(userDoc.id);
    const eventRef = db.collection('events').doc(eventId);
    const existing = await eventRef.get();
    const uploads = await db.collection('uploads').where('userId', '==', userDoc.id).get();
    if (!existing.exists) {
      proposedEvents++;
      if (apply) {
        await eventRef.create({
          ownerId: userDoc.id,
          name: user.event_name || 'My Event',
          status: user.archived ? 'archived' : 'active',
          planId: user.plan || 'free',
          photoQuota: user.photos_limit ?? 5,
          uploadCount: uploads.size,
          pendingUploadCount: Math.max(0, Number(user.pending_upload_count) || 0),
          createdAt: user.createdAt || admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          expiresAt: user.expiresAt || null,
          archivedAt: user.archivedAt || null,
          lifecycleMetadata: { migratedFromLegacyUser: true }
        });
      }
    } else skipped++;

    for (const uploadDoc of uploads.docs) {
      if (uploadDoc.data().eventId) continue;
      proposedUploads++;
      if (apply) await uploadDoc.ref.update({ eventId });
    }

    if (apply) await userDoc.ref.set({ defaultEventId: eventId }, { merge: true });
  }

  console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', proposedEvents, proposedUploads, existingEventsSkipped: skipped }, null, 2));
}

run().catch(error => {
  console.error('Legacy migration failed:', error.message);
  process.exitCode = 1;
});
