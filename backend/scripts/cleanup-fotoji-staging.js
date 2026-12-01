'use strict';

// Controlled FOTOJI staging-to-production cleanup. Dry-run is the default.
// This script intentionally refuses legacy Events In credentials/projects.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const admin = require('firebase-admin');

const TARGET_PROJECT = 'fotoji-staging';
const CONFIRMATION = 'DELETE-FOTOJI-STAGING-TEST-DATA';
const TOP_LEVEL = [
  'users', 'events', 'uploads', 'pending_uploads', 'guest_upload_invites', 'payments',
  'checkouts', 'razorpay_orders', 'event_entitlements', 'gift_registries', 'gift_reservations',
  'partners', 'partner_entitlements', 'partner_pricing', 'event_handover_invites', 'event_audit'
];
const EVENT_CHILD_COLLECTIONS = ['uploads', 'pending_uploads', 'guest_upload_invites', 'gift_registries', 'gift_reservations', 'event_audit'];

function assertTarget() {
  const project = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
  if (project !== TARGET_PROJECT) throw new Error(`Refusing cleanup: Firebase project must be ${TARGET_PROJECT}`);
  if (!process.env.FIREBASE_SERVICE_ACCOUNT && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    // ADC is allowed only when the caller has explicitly selected the target project.
    if (!process.env.GCLOUD_PROJECT && !process.env.GOOGLE_CLOUD_PROJECT) throw new Error('Set FIREBASE_PROJECT_ID=fotoji-staging and provide FOTOJI credentials or ADC');
  }
}

function safeJson(value) {
  return JSON.stringify(value, (_, current) => {
    if (current && typeof current.toDate === 'function') return { __type: 'timestamp', value: current.toDate().toISOString() };
    if (current instanceof Date) return { __type: 'date', value: current.toISOString() };
    if (Buffer.isBuffer(current)) return { __type: 'bytes', value: current.toString('base64') };
    return current;
  }, 2);
}

function redactedId(id) { return crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 12); }
function looksLikeTestEvent(data) {
  const text = `${data.name || ''} ${data.eventName || ''}`.toLowerCase();
  return data.environment !== 'production' || /test|demo|sample|qa|staging|fotoji/i.test(text);
}

async function walkCollection(collectionRef, output, prefix = collectionRef.id) {
  const snap = await collectionRef.get();
  output.push({ collection: prefix, count: snap.size });
  for (const doc of snap.docs) {
    const children = await doc.ref.listCollections();
    for (const child of children) await walkCollection(child, output, `${prefix}/${redactedId(doc.id)}/${child.id}`);
  }
}

async function inventory(db) {
  const collections = [];
  for (const name of TOP_LEVEL) {
    try { await walkCollection(db.collection(name), collections); } catch (error) { collections.push({ collection: name, error: error.message }); }
  }
  const events = await db.collection('events').get();
  const candidates = events.docs.filter(doc => looksLikeTestEvent(doc.data()));
  const dependent = {};
  for (const event of candidates) {
    const id = event.id;
    dependent[id] = {};
    for (const collection of EVENT_CHILD_COLLECTIONS) {
      const snap = await db.collection(collection).where('eventId', '==', id).get();
      dependent[id][collection] = snap.size;
    }
  }
  const uploads = await db.collection('uploads').get();
  const orphanUploads = uploads.docs.filter(doc => !doc.data().eventId && candidates.some(event => event.data().ownerId === doc.data().userId));
  return {
    project: TARGET_PROJECT,
    generatedAt: new Date().toISOString(),
    collections,
    eventCount: events.size,
    candidateEventCount: candidates.length,
    candidateEvents: candidates.map(doc => ({ id: redactedId(doc.id), name: String(doc.data().name || doc.data().eventName || '').slice(0, 120), owner: redactedId(doc.data().ownerId || '') })),
    dependentCounts: Object.fromEntries(Object.entries(dependent).map(([id, counts]) => [redactedId(id), counts])),
    orphanUploadCount: orphanUploads.length,
    mediaAssetsRequireCloudinaryVerification: true,
    note: 'No owner user documents are deletion targets. Authentication accounts are never deleted by this tool.'
  };
}

async function deleteEvent(db, eventId, backupDir) {
  const eventRef = db.collection('events').doc(eventId);
  const event = await eventRef.get();
  if (!event.exists || !looksLikeTestEvent(event.data())) throw new Error(`Event ${eventId} is not an approved test-event target`);
  const records = [{ path: `events/${eventId}`, data: event.data() }];
  for (const collection of EVENT_CHILD_COLLECTIONS) {
    const snap = await db.collection(collection).where('eventId', '==', eventId).get();
    for (const doc of snap.docs) records.push({ path: `${collection}/${doc.id}`, data: doc.data() });
  }
  await fs.mkdir(backupDir, { recursive: true });
  await fs.writeFile(path.join(backupDir, `event-${eventId}.json`), safeJson({ project: TARGET_PROJECT, backedUpAt: new Date().toISOString(), records }));
  for (const record of records.slice(1)) await db.doc(record.path).delete();
  await eventRef.delete();
  return records.length;
}

async function main() {
  assertTarget();
  if (admin.apps.length === 0) admin.initializeApp({ projectId: TARGET_PROJECT, ...(process.env.FIREBASE_SERVICE_ACCOUNT ? { credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) } : {}) });
  const db = admin.firestore();
  const result = await inventory(db);
  console.log(safeJson(result));
  const apply = process.argv.includes('--apply');
  if (!apply) return;
  if (process.env.FOTOJI_CLEANUP_CONFIRM !== CONFIRMATION) throw new Error(`Execution requires FOTOJI_CLEANUP_CONFIRM=${CONFIRMATION}`);
  const ids = process.argv.slice(2).filter(value => value !== '--apply' && value !== '--confirm');
  if (!ids.length) throw new Error('Execution requires explicit event IDs after --apply');
  const backupDir = process.env.FOTOJI_BACKUP_DIR || path.join(process.cwd(), 'local-backups', `fotoji-${Date.now()}`);
  let deletedRecords = 0;
  for (const id of ids) deletedRecords += await deleteEvent(db, id, backupDir);
  console.log(safeJson({ project: TARGET_PROJECT, deletedRecords, backupDir, cloudinary: 'No Cloudinary asset is deleted by this Firestore-only command; verify each publicId separately.' }));
}

if (require.main === module) main().catch(error => { console.error(`Cleanup refused: ${error.message}`); process.exitCode = 1; });
module.exports = { assertTarget, inventory, looksLikeTestEvent, CONFIRMATION, TARGET_PROJECT };
