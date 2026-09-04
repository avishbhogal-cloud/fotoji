const assert = require('node:assert/strict');
const { beforeEach, test } = require('node:test');
const Module = require('node:module');
const supertest = require('supertest');

process.env.FIREBASE_SERVICE_ACCOUNT = '{}';
process.env.CORS_ALLOWED_ORIGINS = 'https://fotoji.test';
process.env.CRON_SECRET = 'test-cron-secret';
process.env.CLOUDINARY_FOLDER_NAMESPACE = 'events-in';
process.env.SMTP_HOST = 'smtp.test';
process.env.SMTP_USER = 'sender@test.example';
process.env.SMTP_PASS = 'test-password';
process.env.SMTP_FROM = 'sender@test.example';
process.env.CONTACT_RECIPIENT = 'recipient@test.example';

const state = {
  tokens: new Map(),
  users: new Map(),
  events: new Map(),
  event_entitlements: new Map(),
  uploads: new Map(),
  payments: new Map(),
  pending_payments: new Map(),
  deletedUploads: [],
  cloudinaryDeletes: [],
  sentEmails: []
};

function firestoreDocument(collectionName, id) {
  const collection = state[collectionName];
  return {
    id,
    async get() {
      const value = collection.get(id);
      return {
        id,
        exists: value !== undefined,
        data: () => value,
        ref: firestoreDocument(collectionName, id)
      };
    },
    async set(value) {
      collection.set(id, value);
    },
    async update(value) {
      collection.set(id, { ...collection.get(id), ...value });
    },
    async delete() {
      collection.delete(id);
      if (collectionName === 'uploads') state.deletedUploads.push(id);
    }
  };
}

function snapshotFor(collectionName, entries = [...state[collectionName].entries()]) {
  const docs = entries.map(([id, value]) => ({
    id,
    data: () => value,
    ref: firestoreDocument(collectionName, id)
  }));
  return { docs, size: docs.length };
}

function firestoreCollection(collectionName) {
  return {
    doc: id => firestoreDocument(collectionName, id),
    async add(value) {
      const id = `created_${state[collectionName].size + 1}`;
      state[collectionName].set(id, value);
      return { id };
    },
    orderBy() {
      return { get: async () => snapshotFor(collectionName) };
    },
    where(field, operator, expected) {
      const matching = [...state[collectionName].entries()]
        .filter(([, value]) => operator === '==' ? value[field] === expected
          : operator === '<=' ? value[field] <= expected
            : operator === '>=' ? value[field] >= expected : false);
      return { get: async () => snapshotFor(collectionName, matching) };
    }
  };
}

const db = { collection: firestoreCollection };
const authApi = {
  async verifyIdToken(token) {
    const user = state.tokens.get(token);
    if (!user) throw new Error('invalid token');
    return user;
  },
  async getUserByEmail(email) {
    const entry = [...state.users.entries()].find(([, user]) => user.email === email);
    if (!entry) {
      const error = new Error('not found');
      error.code = 'auth/user-not-found';
      throw error;
    }
    return { uid: entry[0], email };
  },
  async createUser({ email }) {
    const uid = `user_${state.users.size + 1}`;
    return { uid, email };
  },
  async deleteUser() {}
};

const firestore = Object.assign(() => db, {
  FieldValue: { serverTimestamp: () => 'server-timestamp' },
  Timestamp: { fromDate: date => date }
});
const firebaseAdmin = {
  initializeApp() {},
  credential: { cert: value => value },
  firestore,
  auth: () => authApi
};

let cloudinaryConfig = {};
const cloudinary = {
  config(value) {
    if (value) cloudinaryConfig = value;
    return cloudinaryConfig;
  },
  utils: { api_sign_request: () => 'signature' },
  uploader: {
    async destroy(publicId) {
      state.cloudinaryDeletes.push(publicId);
      return { result: 'ok' };
    }
  }
};

const originalLoad = Module._load;
Module._load = function mockLoad(request, parent, isMain) {
  if (request === 'firebase-admin') return firebaseAdmin;
  if (request === 'cloudinary') return { v2: cloudinary };
  if (request === 'nodemailer') {
    return {
      createTransport: () => ({
        sendMail: async message => {
          state.sentEmails.push(message);
          return {};
        }
      })
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const app = require('../server');
Module._load = originalLoad;

beforeEach(() => {
  state.tokens.clear();
  state.users.clear();
  state.events.clear();
  state.uploads.clear();
  state.payments.clear();
  state.pending_payments.clear();
  state.deletedUploads.length = 0;
  state.cloudinaryDeletes.length = 0;
  state.sentEmails.length = 0;
});

async function request(path, { token, method = 'GET', body } = {}) {
  let pendingRequest = supertest(app)[method.toLowerCase()](path);
  if (token) pendingRequest = pendingRequest.set('Authorization', `Bearer ${token}`);
  if (body) pendingRequest = pendingRequest.send(body);
  const response = await pendingRequest;
  return {
    status: response.status,
    json: async () => response.body
  };
}

const deployedEnvironment = {
  FIREBASE_PROJECT_ID: 'fotoji-staging',
  FIREBASE_SERVICE_ACCOUNT: '{"staging":"credential-placeholder"}',
  FRONTEND_PUBLIC_URL: 'https://staging.fotoji.test',
  BACKEND_PUBLIC_URL: 'https://api.staging.fotoji.test',
  CORS_ALLOWED_ORIGINS: 'https://staging.fotoji.test',
  CLOUDINARY_CLOUD_NAME: 'fotoji-staging',
  CLOUDINARY_API_KEY: 'configured',
  CLOUDINARY_API_SECRET: 'configured',
  CLOUDINARY_FOLDER_NAMESPACE: 'fotoji-staging',
  CRON_SECRET: 'configured'
};

test('staging validation permits PayFast and SMTP to be unconfigured', () => {
  assert.doesNotThrow(() => app.locals.validateEnvironment({ ...deployedEnvironment, APP_ENV: 'staging' }));
});

test('production validation continues to require PayFast and SMTP configuration', () => {
  assert.throws(
    () => app.locals.validateEnvironment({ ...deployedEnvironment, APP_ENV: 'production' }),
    error => {
      for (const name of [
        'PAYFAST_MERCHANT_ID', 'PAYFAST_MERCHANT_KEY', 'PAYFAST_PASSPHRASE',
        'PAYFAST_PROCESS_URL', 'PAYFAST_VALIDATION_URL', 'SMTP_HOST', 'SMTP_USER',
        'SMTP_PASS', 'SMTP_FROM', 'CONTACT_RECIPIENT'
      ]) assert.match(error.message, new RegExp(name));
      return true;
    }
  );
});

test('staging still requires Firebase, URLs, CORS, Cloudinary and cron configuration', () => {
  for (const name of Object.keys(deployedEnvironment)) {
    const environment = { ...deployedEnvironment, APP_ENV: 'staging', [name]: '' };
    assert.throws(() => app.locals.validateEnvironment(environment), new RegExp(name));
  }
});

test('unconfigured staging payment and email endpoints fail with controlled 503 responses', async () => {
  const optional = [
    'PAYFAST_MERCHANT_ID', 'PAYFAST_MERCHANT_KEY', 'PAYFAST_PASSPHRASE',
    'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'CONTACT_RECIPIENT'
  ];
  const saved = Object.fromEntries(optional.map(name => [name, process.env[name]]));
  try {
    for (const name of optional) delete process.env[name];
    const checkout = await request('/api/checkouts', {
      method: 'POST', body: { email: 'buyer@example.com', plan: 'personal' }
    });
    assert.equal(checkout.status, 503);
    assert.deepEqual(await checkout.json(), { error: 'Checkout is not configured' });

    const contact = await request('/api/contact', {
      method: 'POST',
      body: { name: 'Test', email: 'test@example.com', message: 'Hello' }
    });
    assert.equal(contact.status, 503);
    assert.deepEqual(await contact.json(), { error: 'Email service is not configured' });
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('unauthenticated admin request returns 401', async () => {
  const response = await request('/api/admin/users');
  assert.equal(response.status, 401);
});

test('authenticated non-admin request returns 403', async () => {
  state.tokens.set('user-token', { uid: 'user-1', email: 'user@example.com' });
  state.users.set('user-1', { email: 'user@example.com', isAdmin: false });

  const response = await request('/api/admin/users', { token: 'user-token' });
  assert.equal(response.status, 403);
});

test('authenticated administrator request is allowed', async () => {
  state.tokens.set('admin-token', { uid: 'admin-1', email: 'admin@example.com' });
  state.users.set('admin-1', { email: 'admin@example.com', isAdmin: true });

  const response = await request('/api/admin/users', { token: 'admin-token' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).users.length, 1);
});

test('cron endpoints fail closed and require a valid bearer secret', async () => {
  const configuredSecret = process.env.CRON_SECRET;
  delete process.env.CRON_SECRET;
  const unset = await supertest(app).get('/api/cron/process-expired').set('Authorization', 'Bearer test-cron-secret');
  assert.equal(unset.status, 401);
  process.env.CRON_SECRET = configuredSecret;

  const missing = await supertest(app).get('/api/cron/process-expired');
  assert.equal(missing.status, 401);

  const queryOnly = await supertest(app).get('/api/cron/process-expired?secret=test-cron-secret');
  assert.equal(queryOnly.status, 401);

  const invalid = await supertest(app).get('/api/cron/process-expired').set('Authorization', 'Bearer wrong-secret');
  assert.equal(invalid.status, 401);

  const valid = await supertest(app).get('/api/cron/process-expired').set('Authorization', 'Bearer test-cron-secret');
  assert.equal(valid.status, 200);
});

test('administrator account deletion is disabled for staging safety', async () => {
  state.tokens.set('admin-token', { uid: 'admin-1', email: 'admin@example.com' });
  state.users.set('admin-1', { email: 'admin@example.com', isAdmin: true });
  state.users.set('target-1', { email: 'target@example.com' });
  const response = await request('/api/admin/delete-user', {
    token: 'admin-token', method: 'POST', body: { userId: 'target-1' }
  });
  assert.equal(response.status, 409);
  assert.equal(state.users.has('target-1'), true);
});

test('free registration for an existing account returns 409 without changing it', async () => {
  const existing = { email: 'existing@example.com', plan: 'pro', isAdmin: true };
  state.users.set('existing-user', existing);

  const response = await request('/api/register', {
    method: 'POST',
    body: { email: ' EXISTING@example.com ', password: 'valid-password', plan: 'free' }
  });

  assert.equal(response.status, 409);
  assert.deepEqual(state.users.get('existing-user'), existing);
});

test('delete-upload uses stored publicId and rejects another user upload', async () => {
  state.tokens.set('owner-token', { uid: 'owner-1', email: 'owner@example.com' });
  state.users.set('owner-1', { event_name: 'Legacy event', photos_limit: 5 });
  state.uploads.set('owned_upload', { userId: 'owner-1', publicId: 'stored/owned-asset' });
  state.uploads.set('other_upload', { userId: 'owner-2', publicId: 'stored/other-asset' });

  const ownResponse = await request('/api/delete-upload', {
    token: 'owner-token',
    method: 'DELETE',
    body: { uploadId: 'owned_upload', publicId: 'attacker/chosen-asset' }
  });
  assert.equal(ownResponse.status, 200);
  assert.deepEqual(state.cloudinaryDeletes, ['stored/owned-asset']);
  assert.deepEqual(state.deletedUploads, ['owned_upload']);

  const otherResponse = await request('/api/delete-upload', {
    token: 'owner-token',
    method: 'DELETE',
    body: { uploadId: 'other_upload' }
  });
  assert.equal(otherResponse.status, 403);
  assert.deepEqual(state.cloudinaryDeletes, ['stored/owned-asset']);
  assert.equal(state.uploads.has('other_upload'), true);
});

test('payment-status lookup rejects unauthenticated and wrong-user access', async () => {
  state.payments.set('payment_1', { email: 'buyer@example.com', userId: 'buyer-user', status: 'success' });
  state.tokens.set('wrong-token', { uid: 'wrong-user', email: 'wrong@example.com' });

  const unauthenticated = await request('/api/check-payment/payment_1');
  assert.equal(unauthenticated.status, 401);

  const wrongUser = await request('/api/check-payment/payment_1', { token: 'wrong-token' });
  assert.equal(wrongUser.status, 403);
  assert.deepEqual(await wrongUser.json(), { error: 'Unauthorized' });
});

test('unknown plans and malformed identifiers are rejected', async () => {
  const registration = await request('/api/register', {
    method: 'POST',
    body: { email: 'person@example.com', password: 'valid-password', plan: 'enterprise' }
  });
  assert.equal(registration.status, 400);

  state.tokens.set('user-token', { uid: 'user-1', email: 'person@example.com' });
  const deletion = await request('/api/delete-upload', {
    token: 'user-token',
    method: 'DELETE',
    body: { uploadId: '../another-user' }
  });
  assert.equal(deletion.status, 400);
});

test('contact form escapes user-controlled HTML in email templates', async () => {
  const response = await request('/api/contact', {
    method: 'POST',
    body: {
      name: '<b>Alice</b>',
      surname: 'Example',
      email: 'alice@example.com',
      message: '<img src=x onerror=alert(1)>\nHello'
    }
  });

  assert.equal(response.status, 200);
  assert.equal(state.sentEmails.length, 2);
  assert.equal(state.sentEmails[0].html.includes('<img src=x onerror=alert(1)>'), false);
  assert.equal(state.sentEmails[0].html.includes('&lt;img src=x onerror=alert(1)&gt;'), true);
});

test('security headers are present and disallowed CORS origins are rejected', async () => {
  const health = await supertest(app).get('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers['x-content-type-options'], 'nosniff');
  assert.equal(health.headers['x-powered-by'], undefined);

  const blockedOrigin = await supertest(app)
    .get('/api/health')
    .set('Origin', 'https://attacker.example');
  assert.equal(blockedOrigin.status, 403);
  assert.deepEqual(blockedOrigin.body, { error: 'Origin not allowed' });
});
