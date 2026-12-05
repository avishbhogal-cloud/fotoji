const assert = require('node:assert/strict');
const { beforeEach, test } = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const supertest = require('supertest');

process.env.FIREBASE_SERVICE_ACCOUNT = '{}';
process.env.CLOUDINARY_FOLDER_NAMESPACE = 'events-in';

const state = {
  tokens: new Map(),
  users: new Map(),
  events: new Map(),
  event_entitlements: new Map(),
  uploads: new Map(),
  pending_uploads: new Map(),
  guest_upload_invites: new Map(),
  payments: new Map(),
  pending_payments: new Map(),
  resources: new Map(),
  destroyed: []
};

let generatedId = 0;

function ref(collectionName, id) {
  return {
    collectionName,
    id,
    async get() {
      return snapshot(collectionName, id);
    },
    async set(value, options) {
      const current = state[collectionName].get(id) || {};
      state[collectionName].set(id, options?.merge ? { ...current, ...value } : value);
    },
    async create(value) {
      if (state[collectionName].has(id)) throw new Error('already exists');
      state[collectionName].set(id, value);
    },
    async update(value) {
      state[collectionName].set(id, { ...state[collectionName].get(id), ...value });
    },
    async delete() {
      state[collectionName].delete(id);
    }
  };
}

function snapshot(collectionName, id) {
  const value = state[collectionName].get(id);
  return {
    id,
    exists: value !== undefined,
    data: () => value,
    ref: ref(collectionName, id)
  };
}

function query(collectionName, filters = []) {
  return {
    where(field, operator, expected) {
      assert.equal(operator, '==');
      return query(collectionName, [...filters, { field, expected }]);
    },
    orderBy() {
      return this;
    },
    async get() {
      const docs = [...state[collectionName].entries()]
        .filter(([, value]) => filters.every(filter => value[filter.field] === filter.expected))
        .map(([id]) => snapshot(collectionName, id));
      return { docs, size: docs.length };
    }
  };
}

function collection(collectionName) {
  return {
    doc(id = `generated_${++generatedId}`) {
      return ref(collectionName, id);
    },
    async add(value) {
      const documentRef = ref(collectionName, `generated_${++generatedId}`);
      await documentRef.set(value);
      return documentRef;
    },
    where(field, operator, expected) {
      return query(collectionName).where(field, operator, expected);
    },
    orderBy() {
      return query(collectionName);
    }
  };
}

const db = {
  collection,
  async runTransaction(callback) {
    const transaction = {
      get: documentRef => documentRef.get(),
      set: (documentRef, value) => documentRef.set(value),
      update: (documentRef, value) => documentRef.update(value)
    };
    return callback(transaction);
  }
};

const authApi = {
  async verifyIdToken(token) {
    const user = state.tokens.get(token);
    if (!user) throw new Error('invalid token');
    return user;
  },
  async getUserByEmail() {
    const error = new Error('not found');
    error.code = 'auth/user-not-found';
    throw error;
  },
  async createUser() {
    return { uid: 'created-user' };
  },
  async deleteUser() {}
};

const firestore = Object.assign(() => db, {
  FieldValue: { serverTimestamp: () => new Date() },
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
  utils: { api_sign_request: () => 'signed-upload' },
  api: {
    async resource(publicId) {
      const resource = state.resources.get(publicId);
      if (!resource) throw new Error('resource not found');
      return resource;
    }
  },
  uploader: {
    async destroy(publicId) {
      state.destroyed.push(publicId);
      return { result: 'ok' };
    },
    async rename() {}
  }
};

const originalLoad = Module._load;
Module._load = function mockLoad(request, parent, isMain) {
  if (request === 'firebase-admin') return firebaseAdmin;
  if (request === 'cloudinary') return { v2: cloudinary };
  if (request === 'nodemailer') {
    return { createTransport: () => ({ sendMail: async () => ({}) }) };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const app = require('../server');
Module._load = originalLoad;

const guestToken = 'a'.repeat(43);
const guestHash = crypto.createHash('sha256').update(guestToken).digest('hex');

function addInvite(overrides = {}) {
  state.guest_upload_invites.set(guestHash, {
    ownerId: 'owner-1',
    galleryId: 'owner-1',
    eventName: 'Test Event',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    revoked: false,
    ...overrides
  });
}

function validFile(overrides = {}) {
  return {
    fileName: 'photo.jpg',
    fileType: 'image/jpeg',
    fileSize: 1024,
    ...overrides
  };
}

function addEvent(id, overrides = {}) {
  state.events.set(id, {
    ownerId: 'owner-1',
    name: `Event ${id}`,
    status: 'active',
    planId: 'event',
    photoQuota: 5,
    uploadCount: 0,
    pendingUploadCount: 0,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    ...overrides
  });
}

beforeEach(() => {
  for (const value of Object.values(state)) {
    if (value instanceof Map) value.clear();
    if (Array.isArray(value)) value.length = 0;
  }
  generatedId = 0;
  state.users.set('owner-1', {
    email: 'owner@example.com',
    event_name: 'Test Event',
    photos_limit: 5,
    pending_upload_count: 0,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    archived: false
  });
  state.tokens.set('owner-token', { uid: 'owner-1', email: 'owner@example.com' });
});

test('valid guest token can request and finalize an authorized upload', async () => {
  addInvite();
  const authorization = await supertest(app)
    .post('/api/sign-upload')
    .set('X-Guest-Token', guestToken)
    .send(validFile());

  assert.equal(authorization.status, 200);
  assert.equal(authorization.body.folder, 'events-in/owner-1');
  assert.ok(authorization.body.reservationId);

  const publicId = `events-in/owner-1/${authorization.body.public_id}`;
  state.resources.set(publicId, {
    public_id: publicId,
    secure_url: `https://res.cloudinary.com/test/image/upload/${publicId}.jpg`,
    bytes: 1024,
    resource_type: 'image',
    format: 'jpg'
  });

  const finalization = await supertest(app)
    .post('/api/save-upload')
    .set('X-Guest-Token', guestToken)
    .send({ reservationId: authorization.body.reservationId, publicId });

  assert.equal(finalization.status, 200);
  const savedUpload = state.uploads.get(finalization.body.uploadId);
  assert.equal(savedUpload.userId, 'owner-1');
  assert.equal(savedUpload.uploadedBy, 'guest');

  const reused = await supertest(app)
    .post('/api/save-upload')
    .set('X-Guest-Token', guestToken)
    .send({ reservationId: authorization.body.reservationId, publicId });
  assert.equal(reused.status, 409);
});

test('invalid guest token is rejected', async () => {
  const response = await supertest(app)
    .post('/api/sign-upload')
    .set('X-Guest-Token', 'b'.repeat(43))
    .send(validFile());
  assert.equal(response.status, 401);
});

test('expired guest token is rejected', async () => {
  addInvite({ expiresAt: new Date(Date.now() - 1000) });
  const response = await supertest(app)
    .post('/api/sign-upload')
    .set('X-Guest-Token', guestToken)
    .send(validFile());
  assert.equal(response.status, 401);
});

test('revoked guest token is rejected', async () => {
  addInvite({ revoked: true });
  const response = await supertest(app)
    .post('/api/sign-upload')
    .set('X-Guest-Token', guestToken)
    .send(validFile());
  assert.equal(response.status, 401);
});

test('guest cannot finalize an upload reservation for another gallery', async () => {
  addInvite();
  state.pending_uploads.set('other_reservation', {
    ownerId: 'owner-2',
    galleryId: 'owner-2',
    principalType: 'guest',
    inviteHash: guestHash,
    expectedPublicId: 'events-in/owner-2/other_reservation',
    status: 'pending',
    expiresAt: new Date(Date.now() + 60_000)
  });
  const response = await supertest(app)
    .post('/api/save-upload')
    .set('X-Guest-Token', guestToken)
    .send({
      reservationId: 'other_reservation',
      publicId: 'events-in/owner-2/other_reservation'
    });
  assert.equal(response.status, 403);
});

test('upload finalization rejects public ID substitution', async () => {
  addInvite();
  const authorization = await supertest(app)
    .post('/api/sign-upload')
    .set('X-Guest-Token', guestToken)
    .send(validFile());

  const response = await supertest(app)
    .post('/api/save-upload')
    .set('X-Guest-Token', guestToken)
    .send({
      reservationId: authorization.body.reservationId,
      publicId: 'events-in/owner-1/substituted'
    });
  assert.equal(response.status, 400);
  assert.equal(state.uploads.size, 0);
  assert.deepEqual(state.destroyed, []);
});

test('failed finalization cleans up only the reserved Cloudinary asset', async () => {
  addInvite();
  const authorization = await supertest(app)
    .post('/api/sign-upload')
    .set('X-Guest-Token', guestToken)
    .send(validFile());
  const expectedPublicId = `events-in/owner-1/${authorization.body.public_id}`;
  state.resources.set(expectedPublicId, {
    public_id: expectedPublicId,
    secure_url: `https://res.cloudinary.com/test/image/upload/${expectedPublicId}.svg`,
    bytes: 1024,
    resource_type: 'image',
    format: 'svg'
  });

  const response = await supertest(app)
    .post('/api/save-upload')
    .set('X-Guest-Token', guestToken)
    .send({ reservationId: authorization.body.reservationId, publicId: expectedPublicId });

  assert.equal(response.status, 400);
  assert.deepEqual(state.destroyed, [expectedPublicId]);
  assert.equal(state.pending_uploads.get(authorization.body.reservationId).status, 'failed');
  assert.equal(state.users.get('owner-1').pending_upload_count, 0);
});

test('guest cannot delete gallery uploads', async () => {
  addInvite();
  const response = await supertest(app)
    .delete('/api/delete-upload')
    .set('X-Guest-Token', guestToken)
    .send({ uploadId: 'upload_1' });
  assert.equal(response.status, 401);
});

test('authenticated owner upload authorization still works', async () => {
  const response = await supertest(app)
    .post('/api/sign-upload')
    .set('Authorization', 'Bearer owner-token')
    .send(validFile());
  assert.equal(response.status, 200);
  assert.equal(response.body.folder, 'events-in/owner-1');
  assert.equal(state.pending_uploads.get(response.body.reservationId).principalType, 'owner');
});

test('photo quota includes existing uploads and pending reservations', async () => {
  addInvite();
  state.users.get('owner-1').photos_limit = 2;
  state.users.get('owner-1').pending_upload_count = 1;
  state.uploads.set('existing_upload', { userId: 'owner-1' });

  const response = await supertest(app)
    .post('/api/sign-upload')
    .set('X-Guest-Token', guestToken)
    .send(validFile());
  assert.equal(response.status, 403);
});

test('expired and archived galleries reject uploads', async () => {
  addInvite();
  state.users.get('owner-1').expiresAt = new Date(Date.now() - 1000);
  const expired = await supertest(app)
    .post('/api/sign-upload')
    .set('X-Guest-Token', guestToken)
    .send(validFile());
  assert.equal(expired.status, 403);

  const expiredOwner = await supertest(app)
    .post('/api/sign-upload')
    .set('Authorization', 'Bearer owner-token')
    .send(validFile());
  assert.equal(expiredOwner.status, 403);

  state.users.get('owner-1').expiresAt = new Date(Date.now() + 60_000);
  state.users.get('owner-1').archived = true;
  const archived = await supertest(app)
    .post('/api/sign-upload')
    .set('X-Guest-Token', guestToken)
    .send(validFile());
  assert.equal(archived.status, 403);

  const archivedOwner = await supertest(app)
    .post('/api/sign-upload')
    .set('Authorization', 'Bearer owner-token')
    .send(validFile());
  assert.equal(archivedOwner.status, 403);
});

test('invalid file type is rejected', async () => {
  addInvite();
  const response = await supertest(app)
    .post('/api/sign-upload')
    .set('X-Guest-Token', guestToken)
    .send(validFile({ fileType: 'text/html' }));
  assert.equal(response.status, 400);
});

test('oversized upload is rejected', async () => {
  addInvite();
  const response = await supertest(app)
    .post('/api/sign-upload')
    .set('X-Guest-Token', guestToken)
    .send(validFile({ fileSize: 50 * 1024 * 1024 + 1 }));
  assert.equal(response.status, 400);
});

test('invite create, rotate, status and revoke lifecycle never exposes hashes', async () => {
  const firstCreate = await supertest(app)
    .post('/api/guest-invites')
    .set('Authorization', 'Bearer owner-token')
    .send({});
  assert.equal(firstCreate.status, 201);
  assert.match(firstCreate.body.token, /^[A-Za-z0-9_-]{43}$/);

  const firstHash = crypto.createHash('sha256').update(firstCreate.body.token).digest('hex');
  assert.equal(state.guest_upload_invites.get(firstHash).token, undefined);

  const secondCreate = await supertest(app)
    .post('/api/guest-invites')
    .set('Authorization', 'Bearer owner-token')
    .send({});
  assert.equal(secondCreate.status, 201);
  assert.notEqual(secondCreate.body.token, firstCreate.body.token);
  assert.equal(state.guest_upload_invites.get(firstHash).revoked, true);

  const revokedTokenUse = await supertest(app)
    .post('/api/guest-upload/session')
    .set('X-Guest-Token', firstCreate.body.token)
    .send({});
  assert.equal(revokedTokenUse.status, 401);

  const status = await supertest(app)
    .get('/api/guest-invites')
    .set('Authorization', 'Bearer owner-token');
  assert.equal(status.status, 200);
  assert.equal(status.body.active, true);
  assert.equal(status.body.token, undefined);
  assert.equal(status.body.tokenHash, undefined);

  const revoke = await supertest(app)
    .delete('/api/guest-invites')
    .set('Authorization', 'Bearer owner-token')
    .send({});
  assert.equal(revoke.status, 200);
  assert.equal(revoke.body.revoked, 1);

  const latestTokenUse = await supertest(app)
    .post('/api/guest-upload/session')
    .set('X-Guest-Token', secondCreate.body.token)
    .send({});
  assert.equal(latestTokenUse.status, 401);
});

test('automatic first invite is server-idempotent and does not recreate after revocation', async () => {
  addEvent('event-1');
  const first = await supertest(app)
    .post('/api/guest-invites')
    .set('Authorization', 'Bearer owner-token')
    .send({ eventId: 'event-1', ensure: true });
  assert.equal(first.status, 201);
  const firstToken = first.body.token;

  const concurrentRetry = await supertest(app)
    .post('/api/guest-invites')
    .set('Authorization', 'Bearer owner-token')
    .send({ eventId: 'event-1', ensure: true });
  assert.equal(concurrentRetry.status, 409);
  assert.equal(concurrentRetry.body.code, 'INVITE_ALREADY_INITIALIZED');
  assert.equal(state.guest_upload_invites.size, 1);

  const revoke = await supertest(app)
    .delete('/api/guest-invites')
    .set('Authorization', 'Bearer owner-token')
    .send({ eventId: 'event-1' });
  assert.equal(revoke.status, 200);

  const afterRevoke = await supertest(app)
    .post('/api/guest-invites')
    .set('Authorization', 'Bearer owner-token')
    .send({ eventId: 'event-1', ensure: true });
  assert.equal(afterRevoke.status, 409);
  assert.equal(state.guest_upload_invites.size, 1);
  assert.equal(state.guest_upload_invites.get(crypto.createHash('sha256').update(firstToken).digest('hex')).revoked, true);
});

test('expired reservation cleanup releases quota during session access', async () => {
  addInvite();
  state.users.get('owner-1').pending_upload_count = 2;
  state.pending_uploads.set('expired-one', {
    ownerId: 'owner-1',
    status: 'pending',
    expiresAt: new Date(Date.now() - 60_000)
  });
  state.pending_uploads.set('active-one', {
    ownerId: 'owner-1',
    status: 'pending',
    expiresAt: new Date(Date.now() + 60_000)
  });

  const response = await supertest(app)
    .post('/api/guest-upload/session')
    .set('X-Guest-Token', guestToken)
    .send({});
  assert.equal(response.status, 200);
  assert.equal(state.pending_uploads.get('expired-one').status, 'expired');
  assert.equal(state.pending_uploads.get('active-one').status, 'pending');
  assert.equal(state.users.get('owner-1').pending_upload_count, 1);
});

test('gallery archive requires owner authentication and streams verified owner media', async () => {
  const publicId = 'events-in/owner-1/archive-photo';
  state.uploads.set('archive-upload', {
    userId: 'owner-1',
    publicId,
    name: 'guest photo.jpg',
    type: 'image/jpeg'
  });
  state.resources.set(publicId, {
    public_id: publicId,
    secure_url: 'https://res.cloudinary.com/test/image/upload/archive-photo.jpg',
    bytes: 4,
    resource_type: 'image',
    format: 'jpg'
  });

  const unauthenticated = await supertest(app).get('/api/gallery/download');
  assert.equal(unauthenticated.status, 401);
  const guest = await supertest(app)
    .get('/api/gallery/download')
    .set('X-Guest-Token', guestToken);
  assert.equal(guest.status, 401);

  const originalFetch = global.fetch;
  global.fetch = async url => {
    assert.equal(url, state.resources.get(publicId).secure_url);
    return new Response(Buffer.from('jpeg'), { status: 200 });
  };
  try {
    const owner = await supertest(app)
      .get('/api/gallery/download')
      .set('Authorization', 'Bearer owner-token')
      .buffer(true)
      .parse((response, callback) => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    assert.equal(owner.status, 200);
    assert.match(owner.headers['content-type'], /application\/zip/);
    assert.equal(owner.body.subarray(0, 2).toString(), 'PK');
  } finally {
    global.fetch = originalFetch;
  }
});

test('dashboard uses real-time owner and upload listeners', () => {
  const dashboard = fs.readFileSync(path.join(__dirname, '../../frontend/dashboard.html'), 'utf8');
  assert.match(dashboard, /collection\('users'\).*onSnapshot/s);
  assert.match(dashboard, /collection\('uploads'\).*onSnapshot/s);
  assert.match(dashboard, /api\/gallery\/download/);
});

test('new free galleries receive the shared 30-day lifecycle window', async () => {
  const before = Date.now();
  const response = await supertest(app)
    .post('/api/register')
    .send({
      email: 'new-owner@example.com',
      password: 'secure-password',
      plan: 'free',
      eventName: 'Free Event'
    });
  assert.equal(response.status, 200);
  const account = state.users.get('created-user');
  const created = state.events.get(response.body.eventId);
  assert.equal(account.defaultEventId, response.body.eventId);
  assert.equal(account.plan, undefined);
  assert.equal(created.planId, 'free');
  assert.equal(created.photoQuota, 10);
  const duration = created.expiresAt.getTime() - before;
  assert.ok(duration >= 30 * 24 * 60 * 60 * 1000 - 1000);
  assert.ok(duration <= 30 * 24 * 60 * 60 * 1000 + 1000);
});

test('owner can create two distinct events only from server-owned entitlements', async () => {
  for (const entitlementId of ['entitlement-one', 'entitlement-two']) {
    state.event_entitlements.set(entitlementId, {
      ownerId: 'owner-1', status: 'available', planId: 'event', photoQuota: 100, activeDays: 30
    });
  }
  const first = await supertest(app).post('/api/events').set('Authorization', 'Bearer owner-token')
    .send({ name: 'First', entitlementId: 'entitlement-one', photoQuota: 9999 });
  const second = await supertest(app).post('/api/events').set('Authorization', 'Bearer owner-token')
    .send({ name: 'Second', entitlementId: 'entitlement-two' });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.notEqual(first.body.event.id, second.body.event.id);
  assert.equal(state.events.get(first.body.event.id).ownerId, 'owner-1');
  assert.equal(state.events.get(first.body.event.id).photoQuota, 100);
  assert.equal(state.event_entitlements.get('entitlement-one').status, 'consumed');
});

test('event ownership, quota and expiry are isolated per event', async () => {
  addEvent('event-a', { photoQuota: 1 });
  addEvent('event-b', { expiresAt: new Date(Date.now() - 1000) });
  state.uploads.set('event-a-upload', { userId: 'owner-1', eventId: 'event-a' });
  state.tokens.set('other-token', { uid: 'owner-2' });

  const quota = await supertest(app).post('/api/sign-upload').set('Authorization', 'Bearer owner-token')
    .send({ ...validFile(), eventId: 'event-a' });
  const expired = await supertest(app).post('/api/sign-upload').set('Authorization', 'Bearer owner-token')
    .send({ ...validFile(), eventId: 'event-b' });
  const other = await supertest(app).get('/api/events/event-a').set('Authorization', 'Bearer other-token');
  assert.equal(quota.status, 403);
  assert.equal(expired.status, 403);
  assert.equal(other.status, 404);
});

test('guest token is confined to one explicit event and finalized upload records eventId', async () => {
  addEvent('event-a');
  addEvent('event-b');
  addInvite({ eventId: 'event-a', galleryId: undefined });
  const wrongEvent = await supertest(app).post('/api/sign-upload').set('X-Guest-Token', guestToken)
    .send({ ...validFile(), eventId: 'event-b' });
  assert.equal(wrongEvent.status, 200);
  assert.equal(wrongEvent.body.folder, 'events-in/owner-1/event-a');
  const publicId = `${wrongEvent.body.folder}/${wrongEvent.body.public_id}`;
  state.resources.set(publicId, { public_id: publicId, secure_url: `https://res.cloudinary.com/test/image/upload/${publicId}.jpg`, bytes: 1024, resource_type: 'image', format: 'jpg' });
  const finalized = await supertest(app).post('/api/save-upload').set('X-Guest-Token', guestToken)
    .send({ reservationId: wrongEvent.body.reservationId, publicId, eventId: 'event-b' });
  assert.equal(finalized.status, 200);
  assert.equal(state.uploads.get(finalized.body.uploadId).eventId, 'event-a');
});

test('invite rotation affects only the requested event', async () => {
  addEvent('event-a');
  addEvent('event-b');
  const firstA = await supertest(app).post('/api/guest-invites').set('Authorization', 'Bearer owner-token').send({ eventId: 'event-a' });
  const firstB = await supertest(app).post('/api/guest-invites').set('Authorization', 'Bearer owner-token').send({ eventId: 'event-b' });
  await supertest(app).post('/api/guest-invites').set('Authorization', 'Bearer owner-token').send({ eventId: 'event-a' });
  const hashA = crypto.createHash('sha256').update(firstA.body.token).digest('hex');
  const hashB = crypto.createHash('sha256').update(firstB.body.token).digest('hex');
  assert.equal(state.guest_upload_invites.get(hashA).revoked, true);
  assert.equal(state.guest_upload_invites.get(hashB).revoked, false);
});

test('deletion and ZIP download reject an event owned by another account', async () => {
  addEvent('event-a');
  addEvent('event-other', { ownerId: 'owner-2' });
  state.uploads.set('other-event-upload', {
    userId: 'owner-2', eventId: 'event-other', publicId: 'events-in/owner-2/event-other/photo'
  });
  const deletion = await supertest(app).delete('/api/delete-upload').set('Authorization', 'Bearer owner-token')
    .send({ uploadId: 'other-event-upload', eventId: 'event-other' });
  const archive = await supertest(app).get('/api/gallery/download?eventId=event-other')
    .set('Authorization', 'Bearer owner-token');
  assert.equal(deletion.status, 403);
  assert.equal(archive.status, 404);
  assert.equal(state.uploads.has('other-event-upload'), true);
});
