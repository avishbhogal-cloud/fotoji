'use strict';

const fs = require('node:fs');
const path = require('node:path');

const required = [
  'PUBLIC_APP_ENV', 'PUBLIC_API_BASE_URL', 'PUBLIC_SITE_URL',
  'PUBLIC_FIREBASE_API_KEY', 'PUBLIC_FIREBASE_AUTH_DOMAIN',
  'PUBLIC_FIREBASE_PROJECT_ID', 'PUBLIC_FIREBASE_STORAGE_BUCKET',
  'PUBLIC_FIREBASE_MESSAGING_SENDER_ID', 'PUBLIC_FIREBASE_APP_ID'
];
const missing = required.filter(name => !String(process.env[name] || '').trim());
if (missing.length) throw new Error(`Missing public frontend variables: ${missing.join(', ')}`);

const config = {
  environment: process.env.PUBLIC_APP_ENV,
  apiBaseUrl: process.env.PUBLIC_API_BASE_URL.replace(/\/$/, ''),
  publicSiteUrl: process.env.PUBLIC_SITE_URL.replace(/\/$/, ''),
  analyticsId: process.env.PUBLIC_ANALYTICS_ID || '',
  useFirebaseEmulators: false,
  firebase: {
    apiKey: process.env.PUBLIC_FIREBASE_API_KEY,
    authDomain: process.env.PUBLIC_FIREBASE_AUTH_DOMAIN,
    projectId: process.env.PUBLIC_FIREBASE_PROJECT_ID,
    storageBucket: process.env.PUBLIC_FIREBASE_STORAGE_BUCKET,
    messagingSenderId: process.env.PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
    appId: process.env.PUBLIC_FIREBASE_APP_ID
  }
};
const output = path.join(__dirname, '..', 'env-config.js');
fs.writeFileSync(output, `window.__APP_CONFIG__ = ${JSON.stringify(config, null, 2)};\n`, { mode: 0o644 });
console.log(`Generated ${output} for ${config.environment}`);
