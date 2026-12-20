const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const dashboard = fs.readFileSync(path.join(__dirname, '../../frontend/dashboard.html'), 'utf8');
const pricing = fs.readFileSync(path.join(__dirname, '../../frontend/pricing.html'), 'utf8');
const upload = fs.readFileSync(path.join(__dirname, '../../frontend/upload.html'), 'utf8');
const rules = fs.readFileSync(path.join(__dirname, '../../frontend/firestore.rules'), 'utf8');
const migration = fs.readFileSync(path.join(__dirname, '../scripts/migrate-legacy-events.js'), 'utf8');
const marketConfig = require('../market-config');
const partner = fs.readFileSync(path.join(__dirname, '../../frontend/partner.html'), 'utf8');
const claimPage = fs.readFileSync(path.join(__dirname, '../../frontend/claim-event.html'), 'utf8');
const adminPage = fs.readFileSync(path.join(__dirname, '../../frontend/admin.html'), 'utf8');
const registryPage = fs.readFileSync(path.join(__dirname, '../../frontend/registry.html'), 'utf8');

test('multi-event routes authorize owners and bind event-scoped records', () => {
  assert.match(server, /app\.post\('\/api\/events', requireAuth/);
  assert.match(server, /eventDoc\.data\(\)\.ownerId !== ownerId/);
  assert.match(server, /eventId: event\.id/);
  assert.match(server, /where\('eventId', '==', event\.id\)/);
  assert.match(server, /mediaFolder\(ownerId, event\.id/);
});

test('commercial closure exposes catalogue, reseller checkout, media quotas and external registries', () => {
  assert.match(server, /app\.get\('\/api\/catalogue'/);
  assert.match(server, /app\.post\('\/api\/partners\/checkout'/);
  assert.match(server, /pendingVideoCount/);
  assert.match(server, /videoUploadCount/);
  assert.match(server, /externalRegistries/);
});

test('authenticated pricing flow preserves Firebase session and creates owner-bound free events', () => {
  assert.match(server, /app\.post\('\/api\/events\/free', requireAuth, registrationLimiter/);
  assert.match(server, /ownerId,\s*name,\s*status: 'active',[\s\S]*planId: 'free'/s);
  assert.match(pricing, /setPersistence\(firebase\.auth\.Auth\.Persistence\.LOCAL\)/);
  assert.match(pricing, /api\/events\/free/);
  assert.match(pricing, /Authorization': `Bearer \$\{idToken\}`/);
  assert.match(pricing, /authNavLink\.textContent = 'Dashboard'/);
});

test('owner UI selects an event for management and upload', () => {
  assert.match(dashboard, /api\/events/);
  assert.match(dashboard, /dashboard\.html\?event=/);
  assert.match(dashboard, /collection\('events'\).*onSnapshot/s);
  assert.match(upload, /ownerEventId/);
  assert.match(upload, /eventId: ownerEventId/);
});

test('dashboard creates one initial invite and renders an allow-listed high-resolution QR', () => {
  assert.match(dashboard, /Preparing your guest upload link/);
  assert.match(dashboard, /api\/guest-invites/);
  assert.match(dashboard, /inviteCreationLockKey/);
  assert.match(dashboard, /new QRCode\(generated, \{[\s\S]*width: 600,[\s\S]*height: 600,[\s\S]*colorDark: '#000000',[\s\S]*correctLevel: QRCode\.CorrectLevel\.H/s);
  assert.match(dashboard, /function applyQrWordmark\(canvas\)/);
  assert.match(dashboard, /const quietZone = Math\.ceil\(\(4 \* source\.width\) \/ moduleCount\)/);
  assert.match(dashboard, /new Set\(\['www\.fotoji\.co\.za', 'fotoji\.co\.za', 'www\.fotoji\.in', 'fotoji\.in'\]\)/);
  assert.match(dashboard, /const source = qrCanvas \|\| qrImage/);
});

test('event market identity is server-derived, immutable in owner edits, and retained by QR rendering', () => {
  assert.deepEqual(Object.keys(marketConfig.MARKET_CONFIG).sort(), ['in', 'za']);
  assert.equal(marketConfig.marketForHost('www.fotoji.co.za'), 'za');
  assert.equal(marketConfig.marketForHost('www.fotoji.in'), 'in');
  assert.equal(marketConfig.marketForHost('attacker.example'), null);
  assert.match(server, /const EVENT_MARKETS = new Set\(Object\.keys\(MARKET_CONFIG\)\)/);
  assert.match(server, /function deriveEventMarket\(environment = process\.env, host = ''\)/);
  assert.match(server, /FOTOJI_MARKET/);
  assert.match(server, /market: requestMarket\(req\)/);
  assert.match(server, /marketResolutionRequired: !EVENT_MARKETS\.has\(event\.data\.market\)/);
  assert.doesNotMatch(server, /update\.market\s*=/);
  assert.match(dashboard, /selectedEventMarket = eventPayload\.event\.market/);
  assert.match(dashboard, /configuredGuestSiteUrl\(selectedEventMarket\)/);
  assert.match(dashboard, /APP_CONFIG\.environment === 'staging'\) return 'https:\/\/fotoji-staging\.web\.app'/);
});

test('market configuration localizes currency and prevents staging indexing', () => {
  assert.match(pricing, /currentMarket === 'in'/);
  assert.match(pricing, /Select Package/);
  assert.doesNotMatch(pricing, /Available soon/);
  assert.match(server, /db\.runTransaction\(async transaction =>/);
  assert.match(server, /commercial_catalogue_audit/);
  assert.match(server, /promotionalPriceMinor/);
  assert.match(server, /promotionStartAt/);
  assert.match(server, /promotionEndAt/);
  assert.match(server, /effectiveCommercialPlan\(plan\)/);
  assert.match(server, /return effectiveCommercialPlan\(plan\);/);
  const appConfig = fs.readFileSync(path.join(__dirname, '../../frontend/app-config.js'), 'utf8');
  assert.match(appConfig, /noindex,nofollow/);
  assert.match(appConfig, /www\.fotoji\.co\.za/);
  assert.match(appConfig, /www\.fotoji\.in/);
});

test('market resolution maps both hosting and commercial origins', () => {
  const config = fs.readFileSync(path.join(__dirname, '../market-config.js'), 'utf8');
  assert.match(config, /fotoji-za\.web\.app': 'za'/);
  assert.match(config, /fotoji-staging\.web\.app': 'in'/);
  assert.match(config, /www\.fotoji\.co\.za': 'za'/);
  assert.match(config, /www\.fotoji\.in': 'in'/);
  assert.match(server, /const originMarket = marketForHost/);
});

test('PayFast supports optional passphrase and remains UID-gated for acceptance', () => {
  assert.doesNotMatch(server, /PAYFAST_MERCHANT_KEY && process\.env\.PAYFAST_PASSPHRASE && process\.env\.PAYFAST_PROCESS_URL/);
  assert.match(server, /function isPayFastAcceptanceUser\(req\)/);
  assert.match(server, /PAYFAST_ACCEPTANCE_UID/);
  assert.match(server, /acceptanceOverride = await isPayFastAcceptanceUser\(req\)/);
  assert.match(server, /paymentChannelReady\('za', 'retail'\)\) && !acceptanceOverride/);
  assert.match(server, /PAYFAST_ACCEPTANCE_PRICE_MINOR/);
  assert.match(server, /acceptancePriceMinor \/ 100/);
});

test('partner portal uses approved server entitlements and secure handover primitives', () => {
  assert.match(server, /app\.post\('\/api\/partners\/apply', requireAuth/);
  assert.match(server, /status !== 'approved'/);
  assert.match(server, /partner_entitlements/);
  assert.match(server, /event_handover_invites/);
  assert.match(server, /hashInviteToken\(rawToken\)/);
  assert.match(server, /usedAt/);
  assert.match(server, /partner\.market/);
  assert.match(partner, /api\/partners\/apply/);
  assert.match(partner, /api\/partners\/events/);
});

test('India paid checkout is disabled server-side and Starter uses INR', () => {
  assert.match(server, /Paid packages are not yet available in India/);
  assert.match(pricing, /price-free/);
  assert.match(pricing, /₹0/);
  assert.match(pricing, /aria-disabled/);
});

test('handover privacy, pricing controls and admin partner UI are server-controlled', () => {
  assert.match(server, /resellerGalleryAccess/);
  assert.match(server, /event_audit/);
  assert.match(server, /partnerInviteLimiter/);
  assert.match(server, /calculateWholesalePrice/);
  assert.match(server, /partner-pricing/);
  assert.match(claimPage, /api\/events\/claim/);
  assert.match(adminPage, /api\/admin\/partners/);
  assert.match(rules, /match \/partners\/\{uid\} \{ allow read, write: if false; \}/);
  assert.match(rules, /match \/event_handover_invites/);
});

test('Build 04C partner branding, filtering and terms controls are present', () => {
  assert.match(server, /logo-signature/);
  assert.match(server, /CLOUDINARY_FOLDER_NAMESPACE}\/partners/);
  assert.match(server, /partners\/terms\/accept/);
  assert.match(server, /PARTNER_TERMS_VERSION/);
  assert.match(partner, /eventSearch/);
  assert.match(partner, /eventFilter/);
  assert.match(partner, /logoUpload/);
  assert.match(partner, /api\.cloudinary\.com/);
});

test('gift registry is event-scoped, market-aware and transactionally reserved', () => {
  assert.match(server, /gift_registries/);
  assert.match(server, /gift_reservations/);
  assert.match(server, /runTransaction\(async transaction/);
  assert.match(server, /Requested quantity is no longer available/);
  assert.match(server, /safeExternalUrl/);
  assert.match(server, /api\/guest-registry/);
  assert.match(registryPage, /X-Guest-Token/);
  assert.match(rules, /match \/gift_registries/);
});

test('Build 06 reservation lifecycle and contribution boundaries are fail-closed', () => {
  assert.match(server, /guest-registry\/reservations/);
  assert.match(server, /process-registry-reservations/);
  assert.match(server, /CONTRIBUTION_STATES/);
  assert.match(server, /Contributions are not enabled/);
  assert.match(server, /Provider webhook verification is not configured/);
  assert.match(server, /contributions\/status/);
});

test('QR controls and upload failures fail safely without unsafe HTML injection', () => {
  assert.match(dashboard, /id="downloadQrBtn"[^>]*disabled/);
  assert.match(dashboard, /id="copyLinkBtn"[^>]*disabled/);
  assert.match(dashboard, /id="shareLinkBtn"[^>]*disabled/);
  assert.match(dashboard, /function updateQrControls\(usable\)/);
  assert.match(upload, /errorText\.textContent = err\.message \|\| 'Upload failed'/);
  assert.doesNotMatch(upload, /overlay\.innerHTML = `[^`]*\$\{err\.message\}/);
});

test('proposed rules deny client mutations and all guest server collections', () => {
  assert.match(rules, /match \/events\/\{eventId\}/);
  assert.match(rules, /allow write: if false/);
  for (const collection of ['guest_upload_invites', 'pending_uploads', 'event_entitlements', 'checkouts', 'payments']) {
    assert.match(rules, new RegExp(`match /${collection.replace('_', '\\_')}`.replace('\\_', '_')));
  }
});

test('admin multi-event data is loaded through authorized backend APIs', () => {
  assert.match(server, /app\.get\('\/api\/admin\/events'/);
  assert.match(adminPage, /adminData\('\/api\/admin\/events'\)/);
  assert.match(adminPage, /adminData\('\/api\/admin\/payments'\)/);
  assert.doesNotMatch(adminPage, /db\.collection\('(events|uploads|payments)'/);
  assert.match(adminPage, /Deletion disabled for staging/);
});

test('legacy migration is dry-run by default, idempotent and non-destructive', () => {
  assert.match(migration, /apply: process\.argv\.includes\('--apply'\)/);
  assert.match(migration, /if \(!existing\.exists\)/);
  assert.match(migration, /filter\(doc => !doc\.data\(\)\.eventId\)/);
  assert.doesNotMatch(migration, /\.delete\(/);
});

test('staging startup fails clearly when required environment is absent', () => {
  const required = [
    'FIREBASE_PROJECT_ID', 'FIREBASE_SERVICE_ACCOUNT', 'FRONTEND_PUBLIC_URL', 'BACKEND_PUBLIC_URL',
    'CORS_ALLOWED_ORIGINS', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET',
    'CLOUDINARY_FOLDER_NAMESPACE', 'PAYFAST_MERCHANT_ID', 'PAYFAST_MERCHANT_KEY', 'PAYFAST_PASSPHRASE',
    'PAYFAST_PROCESS_URL', 'PAYFAST_VALIDATION_URL', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM',
    'CONTACT_RECIPIENT', 'CRON_SECRET'
  ];
  const env = { ...process.env, APP_ENV: 'staging' };
  for (const name of required) env[name] = '';
  const result = spawnSync(process.execPath, [path.join(__dirname, '../server.js')], { env, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing required staging environment variables/);
});

test('payment activation fails closed and separates retail/reseller capability', () => {
  assert.match(server, /doc\.exists && doc\.data\(\)\.enabled === true/);
  assert.match(server, /return false;/);
  assert.match(server, /paymentChannelReady\('za', 'retail'\)/);
  assert.match(server, /paymentChannelReady\('za', 'reseller'\)/);
  assert.match(server, /retailCheckoutEnabled: retailEnabled/);
  assert.match(server, /resellerCheckoutEnabled: resellerEnabled/);
});
