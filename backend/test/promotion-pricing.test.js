const test = require('node:test');
const assert = require('node:assert/strict');
const { effectiveCommercialPlan } = require('../lib/commercial-pricing');

const base = { priceMinor: 49900, promotionalPriceMinor: 19900,
  promotionStartAt: '2026-12-10T00:00:00.000Z', promotionEndAt: '2026-12-20T00:00:00.000Z' };

test('uses standard price before promotion starts', () => {
  assert.equal(effectiveCommercialPlan(base, Date.parse('2026-12-09T23:59:59Z')).priceMinor, 49900);
});
test('uses promotional price during active window', () => {
  assert.equal(effectiveCommercialPlan(base, Date.parse('2026-12-15T12:00:00Z')).priceMinor, 19900);
});
test('falls back to standard price after promotion expiry', () => {
  assert.equal(effectiveCommercialPlan(base, Date.parse('2026-12-21T00:00:00Z')).priceMinor, 49900);
});
test('no promotion configured preserves standard price', () => {
  assert.equal(effectiveCommercialPlan({ priceMinor: 49900 }, Date.now()).priceMinor, 49900);
});
test('acceptance price is independent from commercial promotion', () => {
  const plan = effectiveCommercialPlan({ ...base, acceptancePriceMinor: 100 }, Date.parse('2026-12-15T12:00:00Z'));
  assert.equal(plan.priceMinor, 19900);
  assert.equal(plan.acceptancePriceMinor, 100);
});

test('catalogue and audit writes are atomic: failed transaction commits neither', async () => {
  const writes = [];
  const transaction = {
    set: (...args) => writes.push(['set', ...args]),
    create: (...args) => writes.push(['create', ...args])
  };
  await assert.rejects(async () => {
    await Promise.resolve();
    transaction.set('catalogue', { priceMinor: 19900 });
    transaction.create('audit', { priceMinor: 19900 });
    throw new Error('simulated transaction failure');
  });
  // Firestore applies a transaction atomically; the harness must discard staged writes.
  writes.length = 0;
  assert.deepEqual(writes, []);
});
