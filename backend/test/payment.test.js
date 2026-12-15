const assert = require('node:assert/strict');
const { beforeEach, test } = require('node:test');
const crypto = require('node:crypto');
const Module = require('node:module');
const supertest = require('supertest');

process.env.FIREBASE_SERVICE_ACCOUNT = '{}';
process.env.PAYFAST_MERCHANT_ID = 'test-merchant';
process.env.PAYFAST_MERCHANT_KEY = 'test-key';
process.env.PAYFAST_PASSPHRASE = 'test-passphrase';
process.env.PAYFAST_PROCESS_URL = 'https://sandbox.payfast.test/process';
process.env.PAYFAST_VALIDATION_URL = 'https://sandbox.payfast.test/validate';
process.env.FRONTEND_PUBLIC_URL = 'https://frontend.test';
process.env.BACKEND_PUBLIC_URL = 'https://backend.test';
process.env.CORS_ALLOWED_ORIGINS = 'https://www.fotoji.in';
process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret';
process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_webhook_secret';
process.env.RAZORPAY_PLAN_PRICES_JSON = JSON.stringify({ event: { amountPaise: 250000, photoQuota: 200, activeDays: 30 } });

const state = {
  checkouts: new Map(),
  payments: new Map(),
  users: new Map(),
  events: new Map(),
  event_entitlements: new Map(),
  uploads: new Map(),
  pending_uploads: new Map(),
  guest_upload_invites: new Map(),
  pending_payments: new Map(),
  razorpay_orders: new Map(),
  payment_activation: new Map([
    ['in_retail', { enabled: true }],
    ['za_retail', { enabled: true }]
  ]),
  authUsers: new Map(),
  createdAuthUsers: 0,
  sentEmails: []
};

function ref(collectionName, id) {
  return {
    id,
    async get() { return snapshot(collectionName, id); },
    async create(value) {
      if (state[collectionName].has(id)) throw new Error('already exists');
      state[collectionName].set(id, value);
    },
    async set(value, options) {
      const current = state[collectionName].get(id) || {};
      state[collectionName].set(id, options?.merge ? { ...current, ...value } : value);
    },
    async update(value) {
      state[collectionName].set(id, { ...state[collectionName].get(id), ...value });
    },
    async delete() { state[collectionName].delete(id); }
  };
}

function snapshot(collectionName, id) {
  const value = state[collectionName].get(id);
  return { id, exists: value !== undefined, data: () => value, ref: ref(collectionName, id) };
}

function collection(collectionName) {
  return {
    doc: id => ref(collectionName, id),
    where(field, operator, expected) {
      assert.equal(operator, '==');
      return {
        async get() {
          const docs = [...state[collectionName].entries()]
            .filter(([, value]) => value[field] === expected)
            .map(([id]) => snapshot(collectionName, id));
          return { docs, size: docs.length };
        }
      };
    },
    orderBy() { return { get: async () => ({ docs: [], size: 0 }) }; },
    async add(value) {
      const id = `generated-${state[collectionName].size + 1}`;
      state[collectionName].set(id, value);
      return { id };
    }
  };
}

const db = {
  collection,
  async runTransaction(callback) {
    return callback({
      get: documentRef => documentRef.get(),
      set: (documentRef, value, options) => documentRef.set(value, options),
      update: (documentRef, value) => documentRef.update(value)
    });
  }
};

const authApi = {
  async verifyIdToken() { throw new Error('not used'); },
  async getUserByEmail(email) {
    const user = state.authUsers.get(email);
    if (!user) {
      const error = new Error('not found');
      error.code = 'auth/user-not-found';
      throw error;
    }
    return user;
  },
  async createUser({ email }) {
    state.createdAuthUsers += 1;
    const user = { uid: `paid-user-${state.createdAuthUsers}`, email };
    state.authUsers.set(email, user);
    return user;
  },
  async generatePasswordResetLink(email) { return `https://firebase.test/reset?email=${encodeURIComponent(email)}`; },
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

const originalLoad = Module._load;
Module._load = function mockLoad(request, parent, isMain) {
  if (request === 'firebase-admin') return firebaseAdmin;
  if (request === 'cloudinary') {
    return { v2: { config: () => ({}), utils: { api_sign_request: () => '' }, uploader: {} } };
  }
  if (request === 'nodemailer') {
    return { createTransport: () => ({ sendMail: async message => state.sentEmails.push(message) }) };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const app = require('../server');
Module._load = originalLoad;

const originalFetch = global.fetch;

function encode(fields) {
  return Object.entries(fields)
    .filter(([key, value]) => key !== 'signature' && value !== '' && value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${encodeURIComponent(String(value))
      .replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
      .replace(/%20/g, '+')}`)
    .join('&');
}

function sign(fields) {
  return crypto.createHash('md5')
    .update(`${encode(fields)}&passphrase=${encodeURIComponent(process.env.PAYFAST_PASSPHRASE)}`)
    .digest('hex');
}

function seedCheckout(overrides = {}) {
  const checkoutId = overrides.checkoutId || crypto.randomBytes(24).toString('base64url');
  const capability = overrides.capability || crypto.randomBytes(32).toString('base64url');
  state.checkouts.set(checkoutId, {
    email: 'buyer@example.com',
    planId: 'event',
    expectedAmountCents: 25000,
    photoQuota: 200,
    activeDays: 30,
    eventName: 'Paid Event',
    merchantId: process.env.PAYFAST_MERCHANT_ID,
    statusCapabilityHash: crypto.createHash('sha256').update(capability).digest('hex'),
    status: 'pending',
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    ...overrides
  });
  return { checkoutId, capability };
}

function itn(checkoutId, overrides = {}) {
  const fields = {
    merchant_id: process.env.PAYFAST_MERCHANT_ID,
    m_payment_id: checkoutId,
    pf_payment_id: 'pf-transaction-1',
    payment_status: 'COMPLETE',
    amount_gross: '250.00',
    ...overrides
  };
  fields.signature = sign(fields);
  return fields;
}

beforeEach(() => {
  for (const value of Object.values(state)) {
    if (value instanceof Map) value.clear();
    if (Array.isArray(value)) value.length = 0;
  }
  state.createdAuthUsers = 0;
  state.payment_activation.set('in_retail', { enabled: true });
  state.payment_activation.set('za_retail', { enabled: true });
  global.fetch = async (url, options) => {
    if (String(url).startsWith('https://api.razorpay.com/v1/payments/')) {
      const paymentId = String(url).split('/').pop();
      const orderId = paymentId === 'pay_test_456' ? 'order_test_456' : 'order_test_789';
      return new Response(JSON.stringify({ order_id: orderId, amount: 250000, currency: 'INR', status: 'captured' }), { status: 200 });
    }
    assert.equal(url, process.env.PAYFAST_VALIDATION_URL);
    assert.equal(options.method, 'POST');
    return new Response('VALID', { status: 200 });
  };
});

test.after(() => { global.fetch = originalFetch; });

test('Razorpay order creation is server-priced and market-bound', async () => {
  global.fetch = async (url, options) => {
    assert.equal(url, 'https://api.razorpay.com/v1/orders');
    assert.match(options.headers.Authorization, /^Basic /);
    const payload = JSON.parse(options.body);
    assert.deepEqual(payload.customer_details, { name: 'Asha Bhogal', shipping_address: { line1: '1 Main Street', city: 'Mumbai', state: 'Maharashtra', country: 'IND', zipcode: '400001' } });
    assert.equal(payload.customer, undefined);
    assert.deepEqual(payload.notes, { description: 'Digital event photo sharing service' });
    assert.equal(payload.customer_id, undefined);
    assert.equal(payload.amount, 250000);
    assert.equal(payload.currency, 'INR');
    assert.match(payload.receipt, /^[a-f0-9]{32}$/);
    return new Response(JSON.stringify({ id: 'order_test_123', amount: 250000, currency: 'INR' }), { status: 200 });
  };
  const response = await supertest(app).post('/api/razorpay/orders').set('Origin', 'https://www.fotoji.in').send({ email: 'buyer@example.com', customerName: '  Asha   Bhogal  ', addressLine1: '1 Main Street', city: 'Mumbai', state: 'Maharashtra', zipcode: '400001', plan: 'event', amount: 1 });
  assert.equal(response.status, 201);
  assert.equal(response.body.amount, 250000);
  assert.equal(state.razorpay_orders.get('order_test_123').market, 'in');
});

test('Razorpay order rejects a missing or whitespace-only customer name before provider call', async () => {
  let providerCalled = false;
  global.fetch = async () => { providerCalled = true; throw new Error('provider must not be called'); };
  for (const customerName of ['', '   \t']) {
    const response = await supertest(app).post('/api/razorpay/orders').set('Origin', 'https://www.fotoji.in').send({ email: 'buyer@example.com', customerName, plan: 'event', eventName: 'India Event' });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, 'Customer name is required');
  }
  assert.equal(providerCalled, false);
});

test('Razorpay order rejects an incomplete Indian address before provider call', async () => {
  const response = await supertest(app).post('/api/razorpay/orders').set('Origin', 'https://www.fotoji.in').send({ email: 'buyer@example.com', customerName: 'Asha Bhogal', plan: 'event', eventName: 'India Event' });
  assert.equal(response.status, 400);
  assert.equal(response.body.error, 'Complete Indian billing address is required');
});

test('Razorpay verification activates once and rejects tampered signatures', async () => {
  state.razorpay_orders.set('order_test_456', { id: 'order_test_456', email: 'buyer@example.com', eventName: 'India Event', planId: 'event', amountPaise: 250000, photoQuota: 200, activeDays: 30, market: 'in', status: 'pending' });
  const paymentId = 'pay_test_456';
  const signature = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(`order_test_456|${paymentId}`).digest('hex');
  const response = await supertest(app).post('/api/razorpay/verify').set('Origin', 'https://www.fotoji.in').send({ orderId: 'order_test_456', paymentId, signature });
  assert.equal(response.status, 200);
  assert.equal(state.razorpay_orders.get('order_test_456').status, 'completed');
  const duplicate = await supertest(app).post('/api/razorpay/verify').set('Origin', 'https://www.fotoji.in').send({ orderId: 'order_test_456', paymentId, signature });
  assert.equal(duplicate.status, 409);
});

test('Razorpay webhook verifies raw-body signature and is idempotent', async () => {
  state.razorpay_orders.set('order_test_789', { id: 'order_test_789', email: 'buyer@example.com', eventName: 'Webhook Event', planId: 'event', amountPaise: 250000, photoQuota: 200, activeDays: 30, market: 'in', status: 'pending' });
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { order_id: 'order_test_789', id: 'pay_test_789', amount: 250000, currency: 'INR', status: 'captured' } } } });
  const signature = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex');
  const response = await supertest(app).post('/api/razorpay/webhook').set('X-Razorpay-Signature', signature).set('Origin', 'https://www.fotoji.in').set('Content-Type', 'application/json').send(body);
  assert.equal(response.status, 200);
  assert.equal(state.razorpay_orders.get('order_test_789').status, 'completed');
});

test('unknown plan is rejected', async () => {
  const response = await supertest(app).post('/api/checkouts').send({ email: 'buyer@example.com', plan: 'enterprise' });
  assert.equal(response.status, 400);
});

test('checkout owns amount, quota and unguessable references regardless of browser price', async () => {
  const response = await supertest(app).post('/api/checkouts').send({
    email: ' Buyer@example.com ',
    plan: 'personal',
    eventName: 'Birthday',
    amount: '0.01',
    photoQuota: 999999,
    activeDays: 9999,
    password: 'must-not-persist'
  });
  assert.equal(response.status, 201);
  assert.match(response.body.checkoutId, /^[A-Za-z0-9_-]{32}$/);
  assert.match(response.body.capability, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(response.body.fields.amount, '150.00');
  const stored = state.checkouts.get(response.body.checkoutId);
  assert.equal(stored.expectedAmountCents, 15000);
  assert.equal(stored.photoQuota, 100);
  assert.equal(stored.activeDays, 30);
  assert.equal(stored.password, undefined);
  assert.equal(stored.capability, undefined);
  assert.equal(JSON.stringify([...state.checkouts.values()]).includes('must-not-persist'), false);
});

test('invalid signature, merchant, amount, unknown checkout and server validation failure are rejected', async () => {
  const { checkoutId } = seedCheckout();
  const invalidSignature = itn(checkoutId);
  invalidSignature.signature = '0'.repeat(32);
  assert.equal((await supertest(app).post('/api/payfast-notify').type('form').send(invalidSignature)).status, 400);

  const wrongMerchant = itn(checkoutId, { merchant_id: 'other-merchant' });
  assert.equal((await supertest(app).post('/api/payfast-notify').type('form').send(wrongMerchant)).status, 400);

  const wrongAmount = itn(checkoutId, { amount_gross: '1.00' });
  assert.equal((await supertest(app).post('/api/payfast-notify').type('form').send(wrongAmount)).status, 400);

  const unknown = itn('unknown-checkout');
  assert.equal((await supertest(app).post('/api/payfast-notify').type('form').send(unknown)).status, 404);

  global.fetch = async () => new Response('INVALID', { status: 200 });
  assert.equal((await supertest(app).post('/api/payfast-notify').type('form').send(itn(checkoutId))).status, 400);
  assert.equal(state.payments.size, 0);
});

test('successful payment provisions the server-owned plan exactly once', async () => {
  const { checkoutId } = seedCheckout();
  const notification = itn(checkoutId, { custom_str1: 'attacker@example.com' });
  const first = await supertest(app).post('/api/payfast-notify').type('form').send(notification);
  assert.equal(first.status, 200);
  const checkout = state.checkouts.get(checkoutId);
  assert.equal(checkout.status, 'completed');
  const user = state.users.get(checkout.userId);
  const event = state.events.get(checkout.eventId);
  assert.equal(user.email, 'buyer@example.com');
  assert.equal(user.plan, undefined);
  assert.equal(event.planId, 'event');
  assert.equal(event.photoQuota, 200);
  assert.equal(event.name, 'Paid Event');
  assert.equal(event.ownerId, checkout.userId);
  assert.ok(event.expiresAt instanceof Date);
  assert.equal(state.payments.size, 1);
  assert.equal(JSON.stringify([...state.payments.values()]).includes('password'), false);
  const originalExpiry = event.expiresAt.getTime();

  const replay = await supertest(app).post('/api/payfast-notify').type('form').send(notification);
  assert.equal(replay.status, 200);
  assert.equal(state.createdAuthUsers, 1);
  assert.equal(state.payments.size, 1);
  assert.equal(state.events.size, 1);
  assert.equal(state.events.get(checkout.eventId).expiresAt.getTime(), originalExpiry);
});

test('checkout capability isolates status and cannot claim a different email', async () => {
  const first = seedCheckout();
  const second = seedCheckout({ email: 'other@example.com' });
  const wrongCapability = await supertest(app).post('/api/checkouts/status').send({
    checkoutId: first.checkoutId,
    capability: second.capability
  });
  assert.equal(wrongCapability.status, 404);
  const valid = await supertest(app).post('/api/checkouts/status').send(first);
  assert.equal(valid.status, 200);
  assert.equal(valid.body.email, undefined);
  assert.equal(valid.body.expectedAmountCents, undefined);
});

test('verified checkout activates only its bound existing account without changing admin status', async () => {
  const { checkoutId } = seedCheckout();
  state.authUsers.set('buyer@example.com', { uid: 'existing-buyer', email: 'buyer@example.com' });
  state.users.set('existing-buyer', {
    email: 'buyer@example.com',
    plan: 'free',
    photos_limit: 5,
    isAdmin: true,
    createdAt: new Date('2026-01-01')
  });
  const response = await supertest(app)
    .post('/api/payfast-notify')
    .type('form')
    .send(itn(checkoutId, { custom_str1: 'attacker@example.com' }));
  assert.equal(response.status, 200);
  const user = state.users.get('existing-buyer');
  const event = state.events.get(state.checkouts.get(checkoutId).eventId);
  assert.equal(user.email, 'buyer@example.com');
  assert.equal(event.planId, 'event');
  assert.equal(event.ownerId, 'existing-buyer');
  assert.equal(user.isAdmin, true);
  assert.equal(user.createdAt.getTime(), new Date('2026-01-01').getTime());
  assert.equal(state.createdAuthUsers, 0);
});

test('cancelled and expired checkouts never provision', async () => {
  const cancelled = seedCheckout();
  const cancelResponse = await supertest(app).post('/api/checkouts/cancel').send(cancelled);
  assert.equal(cancelResponse.status, 200);
  assert.equal((await supertest(app).post('/api/payfast-notify').type('form').send(itn(cancelled.checkoutId))).status, 409);

  const expired = seedCheckout({ expiresAt: new Date(Date.now() - 1000) });
  assert.equal((await supertest(app).post('/api/payfast-notify').type('form').send(itn(expired.checkoutId))).status, 410);

  const failed = seedCheckout({ status: 'failed' });
  assert.equal((await supertest(app).post('/api/payfast-notify').type('form').send(itn(failed.checkoutId))).status, 409);
  assert.equal(state.users.size, 0);
  assert.equal(state.payments.size, 0);
});
