'use strict';

const admin = require('firebase-admin');

function legacyEventId(uid) { return `legacy_${uid}`; }

async function migrateLegacyEvents(db, { apply = false, logger = console } = {}) {
  const users = await db.collection('users').get();
  const summary = {
    mode: apply ? 'apply' : 'dry-run', usersScanned: users.size, legacyUsers: 0,
    eventsToCreate: 0, existingEvents: 0, uploadsToLink: 0, invitesToLink: 0,
    reservationsToLink: 0, defaultEventsToSet: 0, counterMismatches: 0, changesApplied: 0
  };

  for (const userDoc of users.docs) {
    const user = userDoc.data();
    if (!user.event_name && user.photos_limit === undefined) continue;
    summary.legacyUsers++;
    const eventId = legacyEventId(userDoc.id);
    const eventRef = db.collection('events').doc(eventId);
    const [existing, uploads, invites, reservations] = await Promise.all([
      eventRef.get(),
      db.collection('uploads').where('userId', '==', userDoc.id).get(),
      db.collection('guest_upload_invites').where('ownerId', '==', userDoc.id).get(),
      db.collection('pending_uploads').where('ownerId', '==', userDoc.id).get()
    ]);
    const uploadLinks = uploads.docs.filter(doc => !doc.data().eventId);
    const inviteLinks = invites.docs.filter(doc => !doc.data().eventId);
    const reservationLinks = reservations.docs.filter(doc => !doc.data().eventId);
    summary.uploadsToLink += uploadLinks.length;
    summary.invitesToLink += inviteLinks.length;
    summary.reservationsToLink += reservationLinks.length;
    if (user.defaultEventId !== eventId) summary.defaultEventsToSet++;
    if (!existing.exists) summary.eventsToCreate++;
    else {
      summary.existingEvents++;
      if (Number(existing.data().uploadCount) !== uploads.size) summary.counterMismatches++;
    }

    if (!apply) continue;
    if (!existing.exists) {
      await eventRef.create({
        ownerId: userDoc.id, name: user.event_name || 'My Event',
        status: user.archived ? 'archived' : 'active', planId: user.plan || 'free',
        photoQuota: user.photos_limit ?? 5, uploadCount: uploads.size,
        pendingUploadCount: reservations.docs.filter(doc => doc.data().status === 'pending').length,
        createdAt: user.createdAt || admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(), expiresAt: user.expiresAt || null,
        archivedAt: user.archivedAt || null,
        lifecycleMetadata: { migratedFromLegacyUser: true, migrationVersion: 1 }
      });
      summary.changesApplied++;
    } else if (Number(existing.data().uploadCount) !== uploads.size) {
      await eventRef.update({ uploadCount: uploads.size, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      summary.changesApplied++;
    }
    for (const doc of uploadLinks) { await doc.ref.update({ eventId }); summary.changesApplied++; }
    for (const doc of inviteLinks) { await doc.ref.update({ eventId }); summary.changesApplied++; }
    for (const doc of reservationLinks) { await doc.ref.update({ eventId }); summary.changesApplied++; }
    if (user.defaultEventId !== eventId) {
      await userDoc.ref.set({ defaultEventId: eventId }, { merge: true });
      summary.changesApplied++;
    }
  }
  logger.log(JSON.stringify(summary, null, 2));
  return summary;
}

async function main() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT || !process.env.FIREBASE_PROJECT_ID) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT and FIREBASE_PROJECT_ID are required; no default project is used');
  }
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
    projectId: process.env.FIREBASE_PROJECT_ID
  });
  await migrateLegacyEvents(admin.firestore(), { apply: process.argv.includes('--apply') });
}

if (require.main === module) {
  main().catch(error => { console.error('Legacy migration failed:', error.message); process.exitCode = 1; });
}

module.exports = { legacyEventId, migrateLegacyEvents };
