#!/usr/bin/env node
/* Idempotently initializes FOTOJI's approved production catalogue. No existing
 * events, users, entitlements or purchased records are modified. */
const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const expectedProject = 'fotoji-staging';
if (process.env.FIREBASE_PROJECT_ID !== expectedProject) throw new Error(`Refusing to run: FIREBASE_PROJECT_ID must be ${expectedProject}`);
const credentialPath = process.env.FIREBASE_SERVICE_ACCOUNT_FILE;
if (!credentialPath) throw new Error('Set FIREBASE_SERVICE_ACCOUNT_FILE to the verified service-account JSON path');
const serviceAccount = JSON.parse(fs.readFileSync(path.resolve(credentialPath), 'utf8'));
if (serviceAccount.project_id !== expectedProject) throw new Error('Refusing to run: service account project mismatch');
admin.initializeApp({ credential: admin.credential.cert(serviceAccount), projectId: expectedProject });
const db = admin.firestore();
const plans = ['free', 'personal', 'event', 'pro'];
const prices = { za: [0, 15000, 20000, 45000], in: [0, 49900, 79900, 149900] };
const wholesale = { za: [10500, 14000, 31500], in: [34930, 55930, 104930] };
const quotas = { free: [10, 1], personal: [100, 3], event: [250, 5], pro: [500, 10] };
(async () => {
  const batch = db.batch();
  for (const market of ['za', 'in']) for (let i = 0; i < plans.length; i++) {
    const [photoQuota, videoQuota] = quotas[plans[i]];
    batch.set(db.collection('commercial_catalogue').doc(`${market}_${plans[i]}`), { market, planId: plans[i], priceMinor: prices[market][i], currency: market === 'za' ? 'ZAR' : 'INR', photoQuota, videoQuota, maxPhotoSizeBytes: 10485760, maxVideoSizeBytes: 26214400, retentionDays: 30, zipEnabled: true, registryEnabled: true, enabled: false, promotionalPriceMinor: null, initializedBy: 'initialize-production-catalogue', updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  }
  for (const market of ['za', 'in']) for (let i = 0; i < 3; i++) batch.set(db.collection('partner_pricing').doc(`${market}_${plans[i + 1]}`), { market, planId: plans[i + 1], retailPriceCents: prices[market][i + 1], volumeTiers: [], overrides: {}, wholesalePriceMinor: wholesale[market][i], enabled: false, initializedBy: 'initialize-production-catalogue', updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  for (const market of ['za', 'in']) for (const channel of ['retail', 'reseller']) batch.set(db.collection('payment_activation').doc(`${market}_${channel}`), { market, channel, enabled: false, initializedBy: 'initialize-production-catalogue', updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  await batch.commit(); console.log(`Initialized catalogue in ${expectedProject}; paid checkout remains disabled.`);
})().catch(error => { console.error(error.message); process.exitCode = 1; });
