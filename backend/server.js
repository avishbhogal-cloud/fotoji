require('dotenv').config();
const express = require('express');
const { effectiveCommercialPlan } = require('./lib/commercial-pricing');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const admin = require('firebase-admin');
const crypto = require('crypto');
const path = require('path');
const { Readable } = require('stream');
const archiver = require('archiver');
const cloudinary = require('cloudinary').v2;
const nodemailer = require('nodemailer');
const { MARKET_CONFIG, marketForHost, resolveMarket, publicMarketConfig } = require('./market-config');

// ==================== ENVIRONMENT CONFIGURATION ====================
const APP_ENV = String(process.env.APP_ENV || process.env.NODE_ENV || 'local').trim().toLowerCase();
const IS_DEPLOYED_ENV = APP_ENV === 'staging' || APP_ENV === 'production';
const FIREBASE_PROJECT_ID = String(process.env.FIREBASE_PROJECT_ID || '').trim();
const FRONTEND_PUBLIC_URL = String(process.env.FRONTEND_PUBLIC_URL || 'http://localhost:5000').replace(/\/$/, '');
const BACKEND_PUBLIC_URL = String(process.env.BACKEND_PUBLIC_URL || 'http://localhost:3000').replace(/\/$/, '');
const CLOUDINARY_FOLDER_NAMESPACE = String(process.env.CLOUDINARY_FOLDER_NAMESPACE || 'local-media')
  .trim().replace(/^\/+|\/+$/g, '');
const SMTP_FROM = String(process.env.SMTP_FROM || process.env.SMTP_USER || '').trim();
const CONTACT_RECIPIENT = String(process.env.CONTACT_RECIPIENT || '').trim();
const RAZORPAY_PLAN_PRICES = (() => {
  try { return JSON.parse(process.env.RAZORPAY_PLAN_PRICES_JSON || '{}'); } catch { return {}; }
})();
const EVENT_MARKETS = new Set(Object.keys(MARKET_CONFIG));

function deriveEventMarket(environment = process.env, host = '') {
  const explicit = String(environment.FOTOJI_MARKET || '').trim().toLowerCase();
  if (EVENT_MARKETS.has(explicit)) return explicit;
  try {
    const configuredHost = host || new URL(String(environment.FRONTEND_PUBLIC_URL || '')).hostname;
    return marketForHost(configuredHost);
  } catch {
    // Local/test environments may intentionally omit a public URL.
  }
  return null;
}

const CONFIGURED_EVENT_MARKET = deriveEventMarket();
const EVENT_IDENTITY_FIELDS = Object.freeze({
  market: CONFIGURED_EVENT_MARKET,
  environment: APP_ENV
});

function requestMarket(req) {
  const origin = String(req.get('origin') || '').trim();
  try {
    const originMarket = marketForHost(new URL(origin).hostname);
    if (originMarket) return originMarket;
  } catch { /* ignore malformed optional browser metadata */ }
  const configured = resolveMarket({ configured: process.env.FOTOJI_MARKET });
  if (configured) return configured;
  return CONFIGURED_EVENT_MARKET;
}

function publicUrlForMarket(market) {
  const domain = MARKET_CONFIG[market]?.publicDomain;
  if (!domain || !IS_DEPLOYED_ENV) return FRONTEND_PUBLIC_URL;
  return `https://${domain}`;
}

function validateEnvironment(environment = process.env) {
  const environmentName = String(environment.APP_ENV || environment.NODE_ENV || 'local').trim().toLowerCase();
  if (!['local', 'test', 'staging', 'production'].includes(environmentName)) {
    throw new Error(`Unsupported APP_ENV: ${environmentName}`);
  }
  if (environmentName !== 'staging' && environmentName !== 'production') return;
  const deployedRequired = [
    'FIREBASE_PROJECT_ID', 'FIREBASE_SERVICE_ACCOUNT', 'FRONTEND_PUBLIC_URL',
    'BACKEND_PUBLIC_URL', 'CORS_ALLOWED_ORIGINS', 'CLOUDINARY_CLOUD_NAME',
    'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'CLOUDINARY_FOLDER_NAMESPACE',
    'CRON_SECRET'
  ];
  // Integrations are optional at startup. Their endpoints fail closed until
  // approved provider credentials are configured.
  const required = deployedRequired;
  const missing = required.filter(name => !String(environment[name] || '').trim());
  if (missing.length) throw new Error(`Missing required ${environmentName} environment variables: ${missing.join(', ')}`);
  if (new URL(environment.FRONTEND_PUBLIC_URL).protocol !== 'https:' || new URL(environment.BACKEND_PUBLIC_URL).protocol !== 'https:') {
    throw new Error('Deployed public URLs must use HTTPS');
  }
}
validateEnvironment();

// ==================== FIREBASE INIT ====================
const firebaseCredential = process.env.FIREBASE_SERVICE_ACCOUNT
  ? admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
  : admin.credential.applicationDefault();

admin.initializeApp({
  credential: firebaseCredential,
  ...(FIREBASE_PROJECT_ID ? { projectId: FIREBASE_PROJECT_ID } : {})
});

const db = admin.firestore();
const app = express();
app.locals.validateEnvironment = validateEnvironment;
app.locals.deriveEventMarket = deriveEventMarket;
app.locals.eventIdentity = EVENT_IDENTITY_FIELDS;
app.locals.marketConfig = MARKET_CONFIG;
app.locals.publicUrlForMarket = publicUrlForMarket;

// ==================== CLOUDINARY INIT ====================
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const localAllowedOrigins = [
  'http://localhost:5000',
  'http://127.0.0.1:5000'
];
const configuredAllowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean);
const allowedOrigins = new Set([...(IS_DEPLOYED_ENV ? [] : localAllowedOrigins), ...configuredAllowedOrigins]);

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true);
    return callback(new Error('Origin not allowed by CORS'));
  },
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Guest-Token'],
  maxAge: 86400
}));
app.use(express.json({ limit: '100kb', verify: (req, res, buffer) => { req.rawBody = Buffer.from(buffer); } }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));

const registrationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many registration attempts. Please try again later.' }
});
const contactLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many contact requests. Please try again later.' }
});
const paymentStatusLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many payment-status requests. Please try again later.' }
});
const checkoutLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many checkout requests. Please try again later.' }
});
const downloadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many archive requests. Please try again later.' }
});
const partnerInviteLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many invitation attempts. Please try again later.' } });

// ==================== HELPERS ====================
const PLAN_CATALOGUE = Object.freeze({
  free: Object.freeze({ id: 'free', name: 'Starter', priceCents: 0, photoQuota: 10, activeDays: 30 }),
  personal: Object.freeze({ id: 'personal', name: 'Personal', priceCents: 15000, photoQuota: 100, activeDays: 30 }),
  event: Object.freeze({ id: 'event', name: 'Event', priceCents: 20000, photoQuota: 250, activeDays: 30 }),
  pro: Object.freeze({ id: 'pro', name: 'Pro', priceCents: 45000, photoQuota: 500, activeDays: 30 })
});
const INITIAL_MEDIA_LIMITS = Object.freeze({ maxPhotoSizeBytes: 10485760, maxVideoSizeBytes: 26214400 });
const INITIAL_MARKET_CATALOGUE = Object.freeze({
  za: Object.freeze({ free: { ...PLAN_CATALOGUE.free, priceMinor: 0, currency: 'ZAR', videoQuota: 1, ...INITIAL_MEDIA_LIMITS, retentionDays: 30, zipEnabled: true, registryEnabled: true, enabled: true }, personal: { ...PLAN_CATALOGUE.personal, priceMinor: 15000, currency: 'ZAR', videoQuota: 3, ...INITIAL_MEDIA_LIMITS, retentionDays: 30, zipEnabled: true, registryEnabled: true, enabled: true }, event: { ...PLAN_CATALOGUE.event, priceMinor: 20000, currency: 'ZAR', videoQuota: 5, ...INITIAL_MEDIA_LIMITS, retentionDays: 30, zipEnabled: true, registryEnabled: true, enabled: true }, pro: { ...PLAN_CATALOGUE.pro, priceMinor: 45000, currency: 'ZAR', videoQuota: 10, ...INITIAL_MEDIA_LIMITS, retentionDays: 30, zipEnabled: true, registryEnabled: true, enabled: true } }),
  in: Object.freeze({ free: { ...PLAN_CATALOGUE.free, priceMinor: 0, currency: 'INR', videoQuota: 1, ...INITIAL_MEDIA_LIMITS, retentionDays: 30, zipEnabled: true, registryEnabled: true, enabled: true }, personal: { ...PLAN_CATALOGUE.personal, priceMinor: 49900, currency: 'INR', videoQuota: 3, ...INITIAL_MEDIA_LIMITS, retentionDays: 30, zipEnabled: true, registryEnabled: true, enabled: true }, event: { ...PLAN_CATALOGUE.event, priceMinor: 79900, currency: 'INR', videoQuota: 5, ...INITIAL_MEDIA_LIMITS, retentionDays: 30, zipEnabled: true, registryEnabled: true, enabled: true }, pro: { ...PLAN_CATALOGUE.pro, priceMinor: 149900, currency: 'INR', videoQuota: 10, ...INITIAL_MEDIA_LIMITS, retentionDays: 30, zipEnabled: true, registryEnabled: true, enabled: true } })
});
const LEGACY_PLAN_ALIASES = Object.freeze({ '50': 'personal', '150': 'event', '500': 'pro' });

function canonicalPlanId(plan) {
  if (typeof plan !== 'string') return null;
  const normalized = plan.trim().toLowerCase();
  return PLAN_CATALOGUE[normalized] ? normalized : LEGACY_PLAN_ALIASES[normalized] || null;
}

function getPhotoLimit(plan) {
  const planId = canonicalPlanId(plan);
  return planId ? PLAN_CATALOGUE[planId].photoQuota : undefined;
}

const PUBLIC_PLANS = new Set(['free']);
const PAID_PLANS = new Set(['personal', '50', 'event', '150', 'pro', '500']);
const CANONICAL_PAID_PLANS = new Set(['personal', 'event', 'pro']);
const ADMIN_PLANS = new Set([...PUBLIC_PLANS, ...PAID_PLANS, 'unlimited']);
const WHOLESALE_COLLECTION = 'partner_pricing';
const PARTNER_TERMS_VERSION = 'draft-2026-11-29';
const REGISTRY_MARKETS = new Set(['za', 'in']);
const CONTRIBUTION_STATES = new Set(['pending', 'confirmed', 'failed', 'cancelled', 'refunded']);
const CONTRIBUTION_TRANSITIONS = Object.freeze({ pending: new Set(['confirmed', 'failed', 'cancelled']), confirmed: new Set(['refunded']), failed: new Set([]), cancelled: new Set([]), refunded: new Set([]) });
const registryLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many registry requests. Please try again later.' } });

async function getCommercialPlan(market, planId) {
  const canonical = canonicalPlanId(planId);
  if (!canonical || !EVENT_MARKETS.has(market)) return null;
  const fallback = { ...INITIAL_MARKET_CATALOGUE[market][canonical] };
  const configured = market === 'in' ? RAZORPAY_PLAN_PRICES[canonical] : null;
  if (configured) Object.assign(fallback, { priceMinor: configured.amountPaise, photoQuota: configured.photoQuota, retentionDays: configured.activeDays, enabled: true });
  try {
    const doc = await db.collection('commercial_catalogue').doc(`${market}_${canonical}`).get();
    const plan = doc.exists ? { ...fallback, ...doc.data(), id: canonical, market } : { ...fallback, market };
    return effectiveCommercialPlan(plan);
  } catch { return { ...fallback, market }; }
}
function zipDownloadAllowed(eventData = {}) {
  return typeof eventData.zipEnabled === 'boolean'
    ? eventData.zipEnabled
    : !eventData.planId || canonicalPlanId(eventData.planId) !== 'free';
}
async function paymentChannelEnabled(market, channel) {
  try {
    const doc = await db.collection('payment_activation').doc(`${market}_${channel}`).get();
    return doc.exists && doc.data().enabled === true;
  } catch {
    return false;
  }
}

async function paymentChannelReady(market, channel) {
  const configured = market === 'za'
    ? Boolean(process.env.PAYFAST_MERCHANT_ID && process.env.PAYFAST_MERCHANT_KEY && process.env.PAYFAST_PROCESS_URL && process.env.PAYFAST_VALIDATION_URL)
    : Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET && process.env.RAZORPAY_WEBHOOK_SECRET);
  return configured && await paymentChannelEnabled(market, channel);
}

async function isPayFastAcceptanceUser(req) {
  const expectedUid = String(process.env.PAYFAST_ACCEPTANCE_UID || '').trim();
  const header = String(req.headers.authorization || '');
  if (!expectedUid || !header.startsWith('Bearer ')) return false;
  try { return (await admin.auth().verifyIdToken(header.slice(7))).uid === expectedUid; } catch { return false; }
}

function safeExternalUrl(value) {
  try { const url = new URL(String(value || '').trim()); return ['https:'].includes(url.protocol) ? url.href : null; } catch { return null; }
}

function calculateWholesalePrice({ market, planId, partner, at = new Date(), quantity = 1 }) {
  const config = partner || {};
  const base = config.retailPriceCents;
  if (!Number.isInteger(base) || base < 0 || !EVENT_MARKETS.has(market) || canonicalPlanId(planId) !== planId) return null;
  const effective = toDate(config.effectiveFrom);
  if (effective && effective > at) return null;
  const override = config.overrides?.[market]?.[planId];
  const price = Number.isInteger(override) && override >= 0 ? override : base;
  const tiers = Array.isArray(config.volumeTiers) ? config.volumeTiers : [];
  const tier = tiers.filter(item => Number.isInteger(item.minimum) && item.minimum > 0 && item.minimum <= quantity && Number.isInteger(item.priceCents) && item.priceCents >= 0).sort((a, b) => b.minimum - a.minimum)[0];
  return tier ? tier.priceCents : price;
}
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOCUMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PAYMENT_ID_PATTERN = /^[A-Za-z0-9@._+-]{1,200}$/;
const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const PHONE_PATTERNS = Object.freeze({ za: /^\+27\d{9}$/, in: /^\+91\d{10}$/ });
const ALLOWED_UPLOAD_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'video/mp4',
  'video/quicktime',
  'video/webm'
]);
const VIDEO_UPLOAD_TYPES = new Set(['video/mp4', 'video/quicktime', 'video/webm']);
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const UPLOAD_RESERVATION_MINUTES = 15;
const MAX_ARCHIVE_FILES = 100;
const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024;
const GUEST_INVITE_TTL_HOURS = Math.max(
  1,
  Math.min(parseInt(process.env.GUEST_INVITE_TTL_HOURS || '720', 10) || 720, 720)
);

function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && EMAIL_PATTERN.test(email) ? email : null;
}

function normalizeText(value, maxLength, { required = false, multiline = false } = {}) {
  if (value === undefined || value === null) return required ? null : '';
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  if ((required && !normalized) || normalized.length > maxLength) return null;
  const disallowed = multiline ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/ : /[\u0000-\u001F\u007F]/;
  return disallowed.test(normalized) ? null : normalized;
}

function normalizePlan(value, allowedPlans) {
  if (typeof value !== 'string') return null;
  const plan = value.trim().toLowerCase();
  return allowedPlans.has(plan) ? plan : null;
}

function normalizeMarket(value) {
  const market = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return EVENT_MARKETS.has(market) ? market : null;
}

function normalizePhone(value, market) {
  if (typeof value !== 'string') return null;
  const phone = value.replace(/[\s()-]/g, '');
  return PHONE_PATTERNS[market]?.test(phone) ? phone : null;
}

function normalizeDocumentId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return DOCUMENT_ID_PATTERN.test(id) ? id : null;
}

function normalizePaymentId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return PAYMENT_ID_PATTERN.test(id) ? id : null;
}

function normalizeInviteToken(value) {
  if (typeof value !== 'string') return null;
  const token = value.trim();
  return INVITE_TOKEN_PATTERN.test(token) ? token : null;
}

function normalizeFileSize(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_UPLOAD_BYTES ? value : null;
}

function normalizeFileType(value) {
  if (typeof value !== 'string') return null;
  const fileType = value.trim().toLowerCase();
  return ALLOWED_UPLOAD_TYPES.has(fileType) ? fileType : null;
}
function uploadMediaKind(fileType) { return VIDEO_UPLOAD_TYPES.has(fileType) ? 'video' : 'photo'; }

function toDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value.toDate === 'function') return value.toDate();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function hashInviteToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function galleryUnavailableReason(userData, now = new Date()) {
  if (userData.archived === true) return 'Gallery is archived';
  const expiresAt = toDate(userData.expiresAt);
  if (expiresAt && expiresAt <= now) return 'Gallery has expired';
  return null;
}

function inviteExpiryFor(userData, now = new Date()) {
  const tokenExpiry = new Date(now.getTime() + GUEST_INVITE_TTL_HOURS * 60 * 60 * 1000);
  const galleryExpiry = toDate(userData.expiresAt);
  return galleryExpiry && galleryExpiry < tokenExpiry ? galleryExpiry : tokenExpiry;
}

function legacyEventId(ownerId) {
  return `legacy_${ownerId}`;
}

function mediaFolder(ownerId, eventId, { archived = false, legacy = false } = {}) {
  const root = archived ? `${CLOUDINARY_FOLDER_NAMESPACE}-archive` : CLOUDINARY_FOLDER_NAMESPACE;
  return legacy ? `${root}/${ownerId}` : `${root}/${ownerId}/${eventId}`;
}

function legacyEventFromUser(ownerId, userData) {
  if (!userData || (!userData.event_name && userData.photos_limit === undefined)) return null;
  return {
    id: legacyEventId(ownerId),
    ownerId,
    name: userData.event_name || 'My Event',
    status: userData.archived === true ? 'archived' : (galleryUnavailableReason(userData) ? 'expired' : 'active'),
    planId: canonicalPlanId(userData.plan) || userData.plan || 'free',
    photoQuota: userData.photos_limit,
    uploadCount: null,
    pendingUploadCount: Math.max(0, Number(userData.pending_upload_count) || 0),
    createdAt: userData.createdAt || null,
    expiresAt: userData.expiresAt || null,
    archivedAt: userData.archivedAt || null,
    legacy: true
  };
}

function eventUnavailableReason(eventData, now = new Date()) {
  if (eventData.status === 'archived' || eventData.archivedAt) return 'Event is archived';
  if (eventData.status === 'expired') return 'Event has expired';
  const expiresAt = toDate(eventData.expiresAt);
  if (expiresAt && expiresAt <= now) return 'Event has expired';
  return null;
}

async function resolveOwnedEvent(ownerId, requestedEventId, { allowLegacyDefault = true } = {}) {
  const eventId = normalizeDocumentId(requestedEventId);
  if (requestedEventId && !eventId) return { error: 'Invalid event ID', statusCode: 400 };
  if (eventId) {
    const eventDoc = await db.collection('events').doc(eventId).get();
    if (eventDoc.exists) {
      if (eventDoc.data().ownerId !== ownerId) return { error: 'Event not found', statusCode: 404 };
      return { id: eventId, data: eventDoc.data(), ref: eventDoc.ref, legacy: false };
    }
    if (eventId !== legacyEventId(ownerId)) return { error: 'Event not found', statusCode: 404 };
  }

  if (!allowLegacyDefault && !eventId) return { error: 'Event ID is required', statusCode: 400 };
  const userDoc = await db.collection('users').doc(ownerId).get();
  const legacy = userDoc.exists ? legacyEventFromUser(ownerId, userDoc.data()) : null;
  if (!legacy || (eventId && eventId !== legacy.id)) return { error: 'Event not found', statusCode: 404 };
  return { id: legacy.id, data: legacy, ref: userDoc.ref, legacy: true };
}

async function releaseExpiredReservations(event, now = new Date()) {
  const snapshot = event.legacy
    ? await db.collection('pending_uploads').where('ownerId', '==', event.data.ownerId).get()
    : await db.collection('pending_uploads').where('eventId', '==', event.id).get();
  const expiredRefs = snapshot.docs
    .filter(doc => {
      const expiresAt = toDate(doc.data().expiresAt);
      return doc.data().status === 'pending' && expiresAt && expiresAt <= now;
    })
    .map(doc => doc.ref)
    .slice(0, 400);
  if (expiredRefs.length === 0) return 0;

  const counterRef = event.ref;
  return db.runTransaction(async transaction => {
    const eventDoc = await transaction.get(counterRef);
    if (!eventDoc.exists) return 0;

    let released = 0;
    for (const ref of expiredRefs) {
      const reservationDoc = await transaction.get(ref);
      const expiresAt = reservationDoc.exists ? toDate(reservationDoc.data().expiresAt) : null;
      if (
        reservationDoc.exists &&
        reservationDoc.data().status === 'pending' &&
        expiresAt &&
        expiresAt <= now
      ) {
        transaction.update(ref, {
          status: 'expired',
          expiredAt: admin.firestore.FieldValue.serverTimestamp()
        });
        released++;
      }
    }

    if (released > 0) {
      const counterField = event.legacy ? 'pending_upload_count' : 'pendingUploadCount';
      const pendingCount = Math.max(0, Number(eventDoc.data()[counterField]) || 0);
      transaction.update(counterRef, { [counterField]: Math.max(0, pendingCount - released) });
    }
    return released;
  });
}

async function ownerInviteDocuments(ownerId, eventId = null) {
  const snapshot = await db.collection('guest_upload_invites').where('ownerId', '==', ownerId).get();
  return eventId
    ? snapshot.docs.filter(doc => {
      const storedEventId = doc.data().eventId ||
        (doc.data().galleryId === ownerId ? legacyEventId(ownerId) : doc.data().galleryId);
      return storedEventId === eventId;
    })
    : snapshot.docs;
}

function activeInviteData(doc, now = new Date()) {
  const data = doc.data();
  const expiresAt = toDate(data.expiresAt);
  return data.revoked !== true && !data.revokedAt && expiresAt && expiresAt > now
    ? { expiresAt, createdAt: toDate(data.createdAt) }
    : null;
}

function safeArchiveName(value, fallback, format) {
  const original = typeof value === 'string' ? path.basename(value) : '';
  const stem = original.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9._ -]/g, '_').trim();
  const extension = /^[A-Za-z0-9]{2,5}$/.test(format || '') ? format.toLowerCase() : 'bin';
  return `${stem || fallback}.${extension}`;
}

function normalizePassword(value) {
  if (typeof value !== 'string' || value.length < 6 || value.length > 128) return null;
  return /[\u0000-\u001F\u007F]/.test(value) ? null : value;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendInternalError(res, publicMessage = 'An internal server error occurred') {
  return res.status(500).json({ error: publicMessage });
}

function getPlanDays(plan) {
  const planId = canonicalPlanId(plan);
  return planId ? PLAN_CATALOGUE[planId].activeDays : 0;
}

// ==================== FIREBASE AUTH MIDDLEWARE ====================
async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';

    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const idToken = authHeader.substring(7).trim();

    if (!idToken) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const decodedToken = await admin.auth().verifyIdToken(idToken);

    req.user = decodedToken;
    next();
  } catch (error) {
    console.error('❌ Authentication error:', error.message);
    return res.status(401).json({ error: 'Invalid or expired authentication token' });
  }
}

async function requireRazorpayAcceptanceAccount(req, res, next) {
  if (!process.env.RAZORPAY_ACCEPTANCE_UID) return next();
  return requireAuth(req, res, () => {
    if (req.user.uid !== process.env.RAZORPAY_ACCEPTANCE_UID) return res.status(403).json({ error: 'Checkout is restricted to the authorised acceptance account' });
    next();
  });
}

async function requireAdmin(req, res, next) {
  try {
    const userDoc = await db.collection('users').doc(req.user.uid).get();

    if (!userDoc.exists || userDoc.data().isAdmin !== true) {
      return res.status(403).json({ error: 'Administrator access required' });
    }

    next();
  } catch (error) {
    console.error('❌ Administrator authorization error:', error.message);
    return res.status(500).json({ error: 'Unable to verify administrator access' });
  }
}

async function requireUploadPrincipal(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      const idToken = authHeader.substring(7).trim();
      if (!idToken) return res.status(401).json({ error: 'Upload authorization required' });

      const decodedToken = await admin.auth().verifyIdToken(idToken);
      req.uploadPrincipal = {
        type: 'owner',
        ownerId: decodedToken.uid
      };
      return next();
    }

    const token = normalizeInviteToken(req.headers['x-guest-token']);
    if (!token) return res.status(401).json({ error: 'Valid guest upload link required' });

    const tokenHash = hashInviteToken(token);
    const inviteDoc = await db.collection('guest_upload_invites').doc(tokenHash).get();
    if (!inviteDoc.exists) return res.status(401).json({ error: 'Invalid guest upload link' });

    const invite = inviteDoc.data();
    if (invite.revokedAt || invite.revoked === true) {
      return res.status(401).json({ error: 'Guest upload link has been revoked' });
    }

    const expiresAt = toDate(invite.expiresAt);
    if (!expiresAt || expiresAt <= new Date()) {
      return res.status(401).json({ error: 'Guest upload link has expired' });
    }

    const inviteEventId = normalizeDocumentId(invite.eventId ||
      (invite.galleryId === invite.ownerId ? legacyEventId(invite.ownerId) : invite.galleryId));
    if (!normalizeDocumentId(invite.ownerId) || !inviteEventId) {
      return res.status(401).json({ error: 'Invalid guest upload link' });
    }

    req.uploadPrincipal = {
      type: 'guest',
      ownerId: invite.ownerId,
      eventId: inviteEventId,
      inviteHash: tokenHash,
      inviteExpiresAt: expiresAt
    };
    return next();
  } catch (error) {
    console.error('❌ Upload authorization error:', error.message);
    return res.status(401).json({ error: 'Invalid or expired upload authorization' });
  }
}

// ==================== HEALTH CHECK ====================
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ==================== GIFT REGISTRY ====================
async function registryEventForPrincipal(req) {
  const eventId = normalizeDocumentId(req.body?.eventId || req.query?.eventId || req.uploadPrincipal?.eventId);
  if (!eventId) return null;
  const ownerId = req.user?.uid || req.uploadPrincipal?.ownerId;
  const event = await resolveOwnedEvent(ownerId, eventId);
  return event.error ? null : event;
}

async function releaseExpiredRegistryReservations(transaction, eventId, itemId = null) {
  let query = db.collection('gift_reservations').where('eventId', '==', eventId).where('status', '==', 'reserved');
  if (itemId) query = query.where('itemId', '==', itemId);
  const snapshot = await transaction.get(query); const now = new Date(); let released = 0;
  for (const doc of snapshot.docs) { const data = doc.data(); if ((toDate(data.expiresAt) || new Date(0)) <= now) { transaction.update(doc.ref, { status: 'expired', expiredAt: admin.firestore.FieldValue.serverTimestamp() }); released += Number(data.quantity) || 0; } }
  if (released && itemId) transaction.update(db.collection('gift_registries').doc(eventId).collection('items').doc(itemId), { reservedQuantity: admin.firestore.FieldValue.increment(-released), updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  return released;
}

app.get('/api/registries/:eventId', requireAuth, async (req, res) => {
  try { const event = await resolveOwnedEvent(req.user.uid, normalizeDocumentId(req.params.eventId)); if (event.error) return res.status(404).json({ error: 'Event not found' }); const doc = await db.collection('gift_registries').doc(event.id).get(); const items = await db.collection('gift_registries').doc(event.id).collection('items').orderBy('sortOrder').get(); res.json({ registry: doc.exists ? { id: doc.id, ...doc.data() } : null, items: items.docs.map(item => ({ id: item.id, ...item.data() })) }); }
  catch (error) { console.error('Registry owner read error:', error.message); sendInternalError(res, 'Unable to load registry'); }
});

app.put('/api/registries/:eventId', requireAuth, async (req, res) => {
  const title = normalizeText(req.body.title, 160, { required: true }); const welcome = normalizeText(req.body.welcomeMessage, 1000); const visibility = ['guest', 'private', 'disabled'].includes(req.body.visibility) ? req.body.visibility : 'guest'; const externalRegistries = Array.isArray(req.body.externalRegistries) ? req.body.externalRegistries.slice(0, 10).map(item => ({ name: normalizeText(item.name, 100, { required: true }), url: safeExternalUrl(item.url), description: normalizeText(item.description, 300) })).filter(item => item.name && item.url) : [];
  try { const event = await resolveOwnedEvent(req.user.uid, normalizeDocumentId(req.params.eventId)); if (event.error || !title) return res.status(400).json({ error: 'Valid registry details required' }); const market = EVENT_MARKETS.has(event.data.market) ? event.data.market : requestMarket(req); await db.collection('gift_registries').doc(event.id).set({ eventId: event.id, ownerId: req.user.uid, market, currency: market === 'in' ? 'INR' : 'ZAR', title, welcomeMessage: welcome, externalRegistries, visibility, enabled: visibility !== 'disabled', status: 'open', updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true }); res.json({ success: true }); }
  catch (error) { console.error('Registry owner update error:', error.message); sendInternalError(res, 'Unable to save registry'); }
});

app.post('/api/registries/:eventId/items', requireAuth, async (req, res) => {
  const name = normalizeText(req.body.name, 160, { required: true }); const description = normalizeText(req.body.description, 1000); const quantity = Number(req.body.requestedQuantity || 1); const link = req.body.externalUrl ? safeExternalUrl(req.body.externalUrl) : null; const amount = req.body.targetAmountCents === undefined ? null : Number(req.body.targetAmountCents);
  if (!name || !Number.isInteger(quantity) || quantity < 1 || quantity > 10000 || (req.body.externalUrl && !link) || (amount !== null && (!Number.isInteger(amount) || amount < 0))) return res.status(400).json({ error: 'Invalid registry item' });
  try { const event = await resolveOwnedEvent(req.user.uid, normalizeDocumentId(req.params.eventId)); if (event.error) return res.status(404).json({ error: 'Event not found' }); const ref = db.collection('gift_registries').doc(event.id).collection('items').doc(); await ref.set({ name, description, requestedQuantity: quantity, reservedQuantity: 0, externalUrl: link, targetAmountCents: amount, type: req.body.type === 'fund' ? 'fund' : 'gift', imageUrl: safeExternalUrl(req.body.imageUrl), sortOrder: Number(req.body.sortOrder) || 0, createdAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp() }); res.status(201).json({ id: ref.id }); }
  catch (error) { console.error('Registry item create error:', error.message); sendInternalError(res, 'Unable to add registry item'); }
});

app.patch('/api/registries/:eventId/items/:itemId', requireAuth, async (req, res) => {
  try { const event = await resolveOwnedEvent(req.user.uid, normalizeDocumentId(req.params.eventId)); if (event.error) return res.status(404).json({ error: 'Event not found' }); const update = {}; if (req.body.name !== undefined) update.name = normalizeText(req.body.name, 160, { required: true }); if (req.body.description !== undefined) update.description = normalizeText(req.body.description, 1000); if (req.body.externalUrl !== undefined) update.externalUrl = req.body.externalUrl ? safeExternalUrl(req.body.externalUrl) : null; if (req.body.requestedQuantity !== undefined) update.requestedQuantity = Math.max(1, Math.min(10000, Number(req.body.requestedQuantity))); if (req.body.sortOrder !== undefined) update.sortOrder = Math.max(0, Math.min(100000, Number(req.body.sortOrder) || 0)); update.updatedAt = admin.firestore.FieldValue.serverTimestamp(); await db.collection('gift_registries').doc(event.id).collection('items').doc(normalizeDocumentId(req.params.itemId)).update(update); res.json({ success: true }); }
  catch (error) { console.error('Registry item update error:', error.message); sendInternalError(res, 'Unable to update registry item'); }
});

app.delete('/api/registries/:eventId/items/:itemId', requireAuth, async (req, res) => { try { const event = await resolveOwnedEvent(req.user.uid, normalizeDocumentId(req.params.eventId)); if (event.error) return res.status(404).json({ error: 'Event not found' }); await db.collection('gift_registries').doc(event.id).collection('items').doc(normalizeDocumentId(req.params.itemId)).delete(); res.json({ success: true }); } catch (error) { console.error('Registry item delete error:', error.message); sendInternalError(res, 'Unable to remove registry item'); } });

app.get('/api/guest-registry', requireUploadPrincipal, registryLimiter, async (req, res) => {
  try { const eventId = req.uploadPrincipal.eventId; const registry = await db.collection('gift_registries').doc(eventId).get(); if (!registry.exists || registry.data().enabled !== true || registry.data().visibility !== 'guest') return res.status(404).json({ error: 'Registry unavailable' }); const items = await db.collection('gift_registries').doc(eventId).collection('items').orderBy('sortOrder').get(); res.json({ registry: { ...registry.data(), id: registry.id }, items: items.docs.map(item => ({ id: item.id, ...item.data() })) }); } catch (error) { console.error('Guest registry read error:', error.message); sendInternalError(res, 'Unable to load registry'); }
});

app.post('/api/guest-registry/reservations', requireUploadPrincipal, registryLimiter, async (req, res) => {
  const itemId = normalizeDocumentId(req.body.itemId); const quantity = Number(req.body.quantity || 1); const name = normalizeText(req.body.name, 120); const message = normalizeText(req.body.message, 500); if (!itemId || !Number.isInteger(quantity) || quantity < 1 || quantity > 100) return res.status(400).json({ error: 'Invalid reservation' });
  try { const eventId = req.uploadPrincipal.eventId; const itemRef = db.collection('gift_registries').doc(eventId).collection('items').doc(itemId); const reservationRef = db.collection('gift_reservations').doc(); await db.runTransaction(async transaction => { await releaseExpiredRegistryReservations(transaction, eventId, itemId); const [item, registry] = await Promise.all([transaction.get(itemRef), transaction.get(db.collection('gift_registries').doc(eventId))]); if (!registry.exists || registry.data().enabled !== true || !item.exists) throw Object.assign(new Error('Registry item unavailable'), { statusCode: 404 }); const data = item.data(); const available = Math.max(0, Number(data.requestedQuantity || 0) - Number(data.reservedQuantity || 0)); if (available < quantity) throw Object.assign(new Error('Requested quantity is no longer available'), { statusCode: 409 }); transaction.update(itemRef, { reservedQuantity: admin.firestore.FieldValue.increment(quantity), updatedAt: admin.firestore.FieldValue.serverTimestamp() }); transaction.create(reservationRef, { eventId, itemId, quantity, guestName: name || 'Anonymous guest', message: message || null, status: 'reserved', expiresAt: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 24 * 60 * 60 * 1000)), createdAt: admin.firestore.FieldValue.serverTimestamp() }); }); res.status(201).json({ reservationId: reservationRef.id }); } catch (error) { if (error.statusCode) return res.status(error.statusCode).json({ error: error.message }); console.error('Reservation error:', error.message); sendInternalError(res, 'Unable to reserve gift'); }
});

app.post('/api/guest-registry/reservations/:reservationId/cancel', requireUploadPrincipal, registryLimiter, async (req, res) => { try { const id = normalizeDocumentId(req.params.reservationId); const ref = db.collection('gift_reservations').doc(id); await db.runTransaction(async transaction => { const doc = await transaction.get(ref); if (!doc.exists || doc.data().eventId !== req.uploadPrincipal.eventId || doc.data().status !== 'reserved') throw Object.assign(new Error('Reservation unavailable'), { statusCode: 404 }); const itemRef = db.collection('gift_registries').doc(req.uploadPrincipal.eventId).collection('items').doc(doc.data().itemId); transaction.update(ref, { status: 'cancelled', cancelledAt: admin.firestore.FieldValue.serverTimestamp() }); transaction.update(itemRef, { reservedQuantity: admin.firestore.FieldValue.increment(-(Number(doc.data().quantity) || 0)), updatedAt: admin.firestore.FieldValue.serverTimestamp() }); }); res.json({ success: true }); } catch (error) { if (error.statusCode) return res.status(error.statusCode).json({ error: error.message }); console.error('Reservation cancellation error:', error.message); sendInternalError(res, 'Unable to cancel reservation'); } });

app.get('/api/registries/:eventId/reservations', requireAuth, async (req, res) => { try { const event = await resolveOwnedEvent(req.user.uid, normalizeDocumentId(req.params.eventId)); if (event.error) return res.status(404).json({ error: 'Event not found' }); const rows = await db.collection('gift_reservations').where('eventId', '==', event.id).orderBy('createdAt', 'desc').get(); res.json({ reservations: rows.docs.map(doc => ({ id: doc.id, ...doc.data() })) }); } catch (error) { console.error('Registry report error:', error.message); sendInternalError(res, 'Unable to load reservations'); } });

app.post('/api/admin/registries/:eventId/moderation', async (req, res) => { const status = ['open', 'suspended', 'closed'].includes(req.body.status) ? req.body.status : null; if (!status) return res.status(400).json({ error: 'Invalid registry status' }); try { await db.collection('gift_registries').doc(normalizeDocumentId(req.params.eventId)).set({ status, enabled: status === 'open', moderatedBy: req.user.uid, moderatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true }); res.json({ status }); } catch (error) { console.error('Registry moderation error:', error.message); sendInternalError(res, 'Unable to moderate registry'); } });

app.get('/api/admin/contributions/status', async (req, res) => {
  const razorpayConfigured = Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET && process.env.RAZORPAY_WEBHOOK_SECRET);
  res.json({
    za: { provider: 'payfast', configured: Boolean(process.env.PAYFAST_MERCHANT_ID), enabled: false },
    in: { provider: 'razorpay', configured: razorpayConfigured, enabled: false }
  });
});

app.post('/api/contributions', requireAuth, async (req, res) => { const eventId = normalizeDocumentId(req.body.eventId); const amount = Number(req.body.amountCents); const currency = String(req.body.currency || '').toUpperCase(); if (!eventId || !Number.isInteger(amount) || amount <= 0 || !['ZAR', 'INR'].includes(currency)) return res.status(400).json({ error: 'Invalid contribution' }); try { const event = await resolveOwnedEvent(req.user.uid, eventId); if (event.error) return res.status(404).json({ error: 'Event not found' }); return res.status(503).json({ error: 'Contributions are not enabled' }); } catch (error) { console.error('Contribution create error:', error.message); sendInternalError(res, 'Unable to create contribution'); } });

app.post('/api/contributions/webhook-boundary', async (req, res) => { res.status(503).json({ error: 'Provider webhook verification is not configured' }); });

app.get('/api/market-config', (req, res) => {
  const market = requestMarket(req);
  if (!market) return res.status(409).json({ error: 'Market could not be resolved safely' });
  res.json({ market, config: publicMarketConfig(market) });
});

// ==================== OWNER EVENTS ====================
app.get('/api/events', requireAuth, async (req, res) => {
  try {
    const ownerId = req.user.uid;
    const [eventsSnap, userDoc] = await Promise.all([
      db.collection('events').where('ownerId', '==', ownerId).get(),
      db.collection('users').doc(ownerId).get()
    ]);
    const events = eventsSnap.docs.map(doc => {
      const data = doc.data();
      const unavailable = eventUnavailableReason(data);
      return {
        id: doc.id,
        ...data,
        market: EVENT_MARKETS.has(data.market) ? data.market : null,
        marketResolutionRequired: !EVENT_MARKETS.has(data.market),
        status: unavailable === 'Event has expired' ? 'expired' : data.status,
        legacy: false
      };
    });
    const migratedLegacyId = legacyEventId(ownerId);
    if (!events.some(event => event.id === migratedLegacyId) && userDoc.exists) {
      const legacy = legacyEventFromUser(ownerId, userDoc.data());
      if (legacy) events.push(legacy);
    }
    events.sort((left, right) => (toDate(right.createdAt)?.getTime() || 0) - (toDate(left.createdAt)?.getTime() || 0));
    res.json({ events });
  } catch (error) {
    console.error('❌ Event list error:', error);
    sendInternalError(res, 'Unable to load events');
  }
});

app.get('/api/events/:eventId', requireAuth, async (req, res) => {
  try {
    const event = await resolveOwnedEvent(req.user.uid, req.params.eventId);
    if (event.error) return res.status(event.statusCode).json({ error: event.error });
    const uploadsSnap = event.legacy
      ? await db.collection('uploads').where('userId', '==', req.user.uid).get()
      : await db.collection('uploads').where('eventId', '==', event.id).get();
    const unavailable = eventUnavailableReason(event.data);
    res.json({ event: {
      id: event.id,
      ...event.data,
      market: EVENT_MARKETS.has(event.data.market) ? event.data.market : null,
      marketResolutionRequired: !EVENT_MARKETS.has(event.data.market),
      status: unavailable === 'Event has expired' ? 'expired' : event.data.status,
      uploadCount: uploadsSnap.size,
      legacy: event.legacy
    } });
  } catch (error) {
    console.error('❌ Event detail error:', error);
    sendInternalError(res, 'Unable to load event');
  }
});

app.post('/api/events', requireAuth, async (req, res) => {
  const name = normalizeText(req.body.name, 120, { required: true });
  const entitlementId = normalizePaymentId(req.body.entitlementId);
  if (!name || !entitlementId) return res.status(400).json({ error: 'Valid event name and entitlement are required' });
  try {
    const ownerId = req.user.uid;
    const entitlementRef = db.collection('event_entitlements').doc(entitlementId);
    const eventId = crypto.randomBytes(18).toString('base64url');
    const eventRef = db.collection('events').doc(eventId);
    let eventResult;
    await db.runTransaction(async transaction => {
      const entitlementDoc = await transaction.get(entitlementRef);
      if (!entitlementDoc.exists || entitlementDoc.data().ownerId !== ownerId) {
        const error = new Error('Event entitlement not found');
        error.statusCode = 404;
        throw error;
      }
      const entitlement = entitlementDoc.data();
      if (entitlement.status !== 'available') {
        const error = new Error('Event entitlement has already been used');
        error.statusCode = 409;
        throw error;
      }
      const now = new Date();
      const expiresAt = new Date(now.getTime() + entitlement.activeDays * 24 * 60 * 60 * 1000);
      eventResult = {
        ownerId,
        name,
        status: 'active',
        market: requestMarket(req),
        environment: APP_ENV,
        planId: entitlement.planId,
        zipEnabled: entitlement.zipEnabled !== false,
        photoQuota: entitlement.photoQuota,
        uploadCount: 0,
        pendingUploadCount: 0,
        entitlementId,
        paymentCheckoutId: entitlement.checkoutId || null,
        createdAt: admin.firestore.Timestamp.fromDate(now),
        updatedAt: admin.firestore.Timestamp.fromDate(now),
        expiresAt: admin.firestore.Timestamp.fromDate(expiresAt)
      };
      transaction.set(eventRef, eventResult);
      transaction.update(entitlementRef, {
        status: 'consumed',
        eventId,
        consumedAt: admin.firestore.FieldValue.serverTimestamp()
      });
    });
    res.status(201).json({ event: { id: eventId, ...eventResult } });
  } catch (error) {
    console.error('❌ Event creation error:', error);
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    sendInternalError(res, 'Unable to create event');
  }
});

// Authenticated owners can provision an additional free event without going
// through account registration. The owner is taken from the verified token;
// no caller-supplied user ID or plan metadata is trusted.
app.post('/api/events/free', requireAuth, registrationLimiter, async (req, res) => {
  const name = normalizeText(req.body.name, 120, { required: true });
  if (!name) return res.status(400).json({ error: 'A valid event name is required' });

  try {
    const ownerId = req.user.uid;
    const eventId = crypto.randomBytes(18).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + PLAN_CATALOGUE.free.activeDays * 24 * 60 * 60 * 1000);
    const catalogue = await getCommercialPlan(requestMarket(req), 'free');
    const event = {
      ownerId,
      name,
      status: 'active',
      market: requestMarket(req),
      environment: APP_ENV,
      planId: 'free',
      photoQuota: PLAN_CATALOGUE.free.photoQuota,
      videoQuota: catalogue.videoQuota,
      maxPhotoSizeBytes: catalogue.maxPhotoSizeBytes,
      maxVideoSizeBytes: catalogue.maxVideoSizeBytes,
      uploadCount: 0,
      pendingUploadCount: 0,
      createdAt: admin.firestore.Timestamp.fromDate(now),
      updatedAt: admin.firestore.Timestamp.fromDate(now),
      expiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
      entitlementId: `free_${eventId}`
    };
    await db.collection('events').doc(eventId).create(event);
    res.status(201).json({ event: { id: eventId, ...event } });
  } catch (error) {
    console.error('❌ Free event creation error:', error);
    sendInternalError(res, 'Unable to create free event');
  }
});

app.patch('/api/events/:eventId', requireAuth, async (req, res) => {
  const name = req.body.name === undefined ? undefined : normalizeText(req.body.name, 120, { required: true });
  const action = req.body.action === undefined ? undefined : normalizeText(req.body.action, 20, { required: true });
  if (name === null || (action !== undefined && action !== 'archive')) {
    return res.status(400).json({ error: 'Invalid event update' });
  }
  try {
    const event = await resolveOwnedEvent(req.user.uid, req.params.eventId, { allowLegacyDefault: false });
    if (event.error) return res.status(event.statusCode).json({ error: event.error });
    if (event.legacy) return res.status(409).json({ error: 'Migrate this legacy event before updating it' });
    const update = { updatedAt: admin.firestore.FieldValue.serverTimestamp() };
    if (name !== undefined) update.name = name;
    if (action === 'archive') {
      update.status = 'archived';
      update.archivedAt = admin.firestore.FieldValue.serverTimestamp();
    }
    await event.ref.update(update);
    res.json({ success: true });
  } catch (error) {
    console.error('❌ Event update error:', error);
    sendInternalError(res, 'Unable to update event');
  }
});

// ==================== GUEST UPLOAD INVITES ====================
app.get('/api/guest-invites', requireAuth, async (req, res) => {
  try {
    const event = await resolveOwnedEvent(req.user.uid, req.query.eventId);
    if (event.error) return res.status(event.statusCode).json({ error: event.error });
    const activeInvites = (await ownerInviteDocuments(req.user.uid, event.id))
      .map(activeInviteData)
      .filter(Boolean)
      .sort((left, right) => right.expiresAt - left.expiresAt);
    const active = activeInvites[0];
    res.json({
      active: Boolean(active),
      expiresAt: active ? active.expiresAt.toISOString() : null,
      createdAt: active?.createdAt ? active.createdAt.toISOString() : null
    });
  } catch (error) {
    console.error('❌ Guest invite status error:', error);
    sendInternalError(res, 'Unable to load guest upload link status');
  }
});

app.post('/api/guest-invites', requireAuth, async (req, res) => {
  try {
    const ownerId = req.user.uid;
    const ensureInitialInvite = req.body.ensure === true;
    const event = await resolveOwnedEvent(ownerId, req.body.eventId);
    if (event.error) return res.status(event.statusCode).json({ error: event.error });
    const unavailable = eventUnavailableReason(event.data);
    if (unavailable) return res.status(403).json({ error: unavailable });
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashInviteToken(token);
    const inviteRef = db.collection('guest_upload_invites').doc(tokenHash);
    const existingInviteDocs = await ownerInviteDocuments(ownerId, event.id);
    let inviteResult;

    await db.runTransaction(async transaction => {
      const eventDoc = await transaction.get(event.ref);
      if (!eventDoc.exists) {
        const error = new Error('Event not found');
        error.statusCode = 404;
        throw error;
      }

      const currentEvent = event.legacy
        ? legacyEventFromUser(ownerId, eventDoc.data())
        : { id: event.id, ...eventDoc.data() };
      const currentUnavailable = eventUnavailableReason(currentEvent);
      if (currentUnavailable) {
        const error = new Error(currentUnavailable);
        error.statusCode = 403;
        throw error;
      }

      // Automatic first-invite creation is idempotent per event. The marker is
      // written in the same transaction as the invite so concurrent tabs cannot
      // rotate one another's first link, and revocation remains final until the
      // owner explicitly rotates a new link.
      if (ensureInitialInvite && currentEvent.firstInviteCreated === true) {
        inviteResult = { alreadyInitialized: true };
        return;
      }

      const expiresAt = inviteExpiryFor(currentEvent);
      for (const existingDoc of existingInviteDocs) {
        if (activeInviteData(existingDoc)) {
          transaction.update(existingDoc.ref, {
            revoked: true,
            revokedAt: admin.firestore.FieldValue.serverTimestamp(),
            revokedReason: 'rotated'
          });
        }
      }
      transaction.set(inviteRef, {
        ownerId,
        eventId: event.id,
        eventName: currentEvent.name || currentEvent.event_name || 'My Event',
        expiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
        revoked: false,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });
      transaction.update(event.ref, { firstInviteCreated: true });
      inviteResult = { expiresAt, eventName: currentEvent.name || currentEvent.event_name || 'My Event' };
    });

    if (inviteResult.alreadyInitialized) {
      return res.status(409).json({ error: 'Guest upload link already initialized', code: 'INVITE_ALREADY_INITIALIZED' });
    }

    res.status(201).json({
      token,
      eventId: event.id,
      eventName: inviteResult.eventName,
      expiresAt: inviteResult.expiresAt.toISOString()
    });
  } catch (error) {
    console.error('❌ Create guest invite error:', error);
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    sendInternalError(res, 'Unable to create guest upload link');
  }
});

app.delete('/api/guest-invites', requireAuth, async (req, res) => {
  try {
    const suppliedToken = req.body.token;
    const token = suppliedToken === undefined ? null : normalizeInviteToken(suppliedToken);
    if (suppliedToken !== undefined && !token) {
      return res.status(400).json({ error: 'Invalid guest invite token' });
    }

    let inviteDocs;
    if (token) {
      const inviteDoc = await db.collection('guest_upload_invites').doc(hashInviteToken(token)).get();
      if (!inviteDoc.exists || inviteDoc.data().ownerId !== req.user.uid) {
        return res.status(404).json({ error: 'Guest upload link not found' });
      }
      inviteDocs = [inviteDoc];
    } else {
      const event = await resolveOwnedEvent(req.user.uid, req.body.eventId);
      if (event.error) return res.status(event.statusCode).json({ error: event.error });
      inviteDocs = await ownerInviteDocuments(req.user.uid, event.id);
    }

    const activeDocs = inviteDocs.filter(doc => activeInviteData(doc));
    await db.runTransaction(async transaction => {
      for (const inviteDoc of activeDocs) {
        transaction.update(inviteDoc.ref, {
          revoked: true,
          revokedAt: admin.firestore.FieldValue.serverTimestamp(),
          revokedReason: 'owner'
        });
      }
    });
    res.json({ success: true, revoked: activeDocs.length });
  } catch (error) {
    console.error('❌ Revoke guest invite error:', error);
    sendInternalError(res, 'Unable to revoke guest upload link');
  }
});

async function eventForUploadRequest(req) {
  const requestedEventId = req.uploadPrincipal.type === 'guest'
    ? req.uploadPrincipal.eventId
    : req.body.eventId;
  const event = await resolveOwnedEvent(req.uploadPrincipal.ownerId, requestedEventId);
  if (!event.error) req.uploadPrincipal.eventId = event.id;
  return event;
}

app.post('/api/guest-upload/session', requireUploadPrincipal, async (req, res) => {
  try {
    const { type } = req.uploadPrincipal;
    const event = await eventForUploadRequest(req);
    if (event.error) return res.status(event.statusCode).json({ error: event.error });
    await releaseExpiredReservations(event);
    const unavailable = eventUnavailableReason(event.data);
    if (unavailable) return res.status(403).json({ error: unavailable });

    const uploadsSnap = event.legacy
      ? await db.collection('uploads').where('userId', '==', event.data.ownerId).get()
      : await db.collection('uploads').where('eventId', '==', event.id).get();
    res.json({
      authorized: true,
      principalType: type,
      eventId: event.id,
      eventName: event.data.name || 'My Event',
      uploadsUsed: uploadsSnap.size,
      photosLimit: event.data.photoQuota,
      videosUsed: Number(event.data.videoUploadCount || 0),
      videosLimit: event.data.videoQuota ?? 0
    });
  } catch (error) {
    console.error('❌ Guest upload session error:', error);
    sendInternalError(res, 'Unable to load guest upload session');
  }
});

// ==================== CLOUDINARY SIGNED UPLOAD ====================
// Authenticated owners and authorized guests receive a one-file, short-lived reservation.
app.post('/api/sign-upload', requireUploadPrincipal, async (req, res) => {
  try {
    const fileType = normalizeFileType(req.body.fileType);
    const fileSize = normalizeFileSize(req.body.fileSize);
    const fileName = normalizeText(req.body.fileName, 255, { required: true });
    if (!fileType) return res.status(400).json({ error: 'File type is not allowed' });
    if (!fileSize) return res.status(400).json({ error: 'File size is invalid or exceeds 50MB' });
    if (!fileName) return res.status(400).json({ error: 'Invalid file name' });
    const mediaKind = uploadMediaKind(fileType);

    const { ownerId, type, inviteHash } = req.uploadPrincipal;
    const event = await eventForUploadRequest(req);
    if (event.error) return res.status(event.statusCode).json({ error: event.error });
    await releaseExpiredReservations(event);
    const uploadsSnap = event.legacy
      ? await db.collection('uploads').where('userId', '==', ownerId).get()
      : await db.collection('uploads').where('eventId', '==', event.id).get();
    const reservationId = crypto.randomBytes(18).toString('base64url');
    const folder = mediaFolder(ownerId, event.id, { legacy: event.legacy });
    const expectedPublicId = `${folder}/${reservationId}`;
    const reservationRef = db.collection('pending_uploads').doc(reservationId);
    const counterRef = event.ref;
    const reservationExpiresAt = new Date(Date.now() + UPLOAD_RESERVATION_MINUTES * 60 * 1000);

    await db.runTransaction(async transaction => {
      const eventDoc = await transaction.get(counterRef);
      if (!eventDoc.exists) {
        const error = new Error('Event not found');
        error.statusCode = 404;
        throw error;
      }

      const eventData = event.legacy ? legacyEventFromUser(ownerId, eventDoc.data()) : eventDoc.data();
      const maxSize = mediaKind === 'video' ? Number(eventData.maxVideoSizeBytes || eventData.maxFileSizeBytes || INITIAL_MEDIA_LIMITS.maxVideoSizeBytes) : Number(eventData.maxPhotoSizeBytes || eventData.maxFileSizeBytes || INITIAL_MEDIA_LIMITS.maxPhotoSizeBytes);
      if (fileSize > maxSize) { const error = new Error(`${mediaKind === 'video' ? 'Video' : 'Photo'} file exceeds the event limit`); error.statusCode = 413; throw error; }
      const unavailable = eventUnavailableReason(eventData);
      if (unavailable) {
        const error = new Error(unavailable);
        error.statusCode = 403;
        throw error;
      }

      const pendingField = event.legacy ? 'pending_upload_count' : 'pendingUploadCount';
      const pendingCount = Math.max(0, Number(eventDoc.data()[pendingField]) || 0);
      const quota = mediaKind === 'video' ? (eventData.videoQuota ?? 0) : eventData.photoQuota;
      const used = mediaKind === 'video' ? Number(eventData.videoUploadCount || 0) : uploadsSnap.docs.filter(doc => !VIDEO_UPLOAD_TYPES.has(doc.data().type)).length;
      const pendingMediaField = mediaKind === 'video' ? 'pendingVideoCount' : 'pendingPhotoCount';
      const pendingMedia = eventDoc.data()[pendingMediaField] === undefined ? pendingCount : Number(eventDoc.data()[pendingMediaField] || 0);
      if (quota !== 'unlimited' && used + pendingMedia >= Number(quota || 0)) {
        const error = new Error(`${mediaKind === 'video' ? 'Video' : 'Photo'} upload limit reached (${quota})`);
        error.statusCode = 403;
        throw error;
      }

      transaction.set(reservationRef, {
        ownerId,
        eventId: event.id,
        principalType: type,
        inviteHash: inviteHash || null,
        expectedPublicId,
        fileName,
        fileType,
        mediaKind,
        fileSize,
        status: 'pending',
        expiresAt: admin.firestore.Timestamp.fromDate(reservationExpiresAt),
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });
      const pendingUpdate = { [pendingField]: pendingCount + 1 };
      if (!event.legacy) pendingUpdate[mediaKind === 'video' ? 'pendingVideoCount' : 'pendingPhotoCount'] = Number(eventDoc.data()[mediaKind === 'video' ? 'pendingVideoCount' : 'pendingPhotoCount'] || 0) + 1;
      transaction.update(counterRef, pendingUpdate);
    });

    const timestamp = Math.round(new Date().getTime() / 1000);
    const paramsToSign = {
      timestamp,
      folder,
      public_id: reservationId
    };
    const signature = cloudinary.utils.api_sign_request(
      paramsToSign,
      process.env.CLOUDINARY_API_SECRET
    );

    res.json({
      signature,
      timestamp,
      folder,
      public_id: reservationId,
      reservationId,
      expiresAt: reservationExpiresAt.toISOString(),
      cloud_name: cloudinary.config().cloud_name,
      api_key: cloudinary.config().api_key
    });
  } catch (error) {
    console.error('❌ Sign upload error:', error);
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    sendInternalError(res, 'Unable to authorize upload');
  }
});

function principalMatchesReservation(principal, reservation) {
  const reservationEventId = reservation.eventId ||
    (reservation.galleryId === reservation.ownerId ? legacyEventId(reservation.ownerId) : reservation.galleryId);
  const principalEventId = principal.eventId || reservationEventId;
  if (reservation.ownerId !== principal.ownerId || reservationEventId !== principalEventId) return false;
  if (reservation.principalType === 'owner') return principal.type === 'owner';
  return principal.type === 'guest' && reservation.inviteHash === principal.inviteHash;
}

function cloudinaryTypeMatches(fileType, resource) {
  const format = String(resource.format || '').toLowerCase();
  const expectedFormats = {
    'image/jpeg': new Set(['jpg', 'jpeg']),
    'image/png': new Set(['png']),
    'image/webp': new Set(['webp']),
    'image/gif': new Set(['gif']),
    'image/heic': new Set(['heic']),
    'image/heif': new Set(['heif'])
  };
  return resource.resource_type === 'image' && expectedFormats[fileType]?.has(format) === true;
}

async function cleanupExpectedOrphan(reservationRef, reservation, publicId) {
  if (!reservation || publicId !== reservation.expectedPublicId) return false;
  try {
    const current = await reservationRef.get();
    if (!current.exists || current.data().status !== 'pending') return false;
    if (current.data().expectedPublicId !== publicId || current.data().ownerId !== reservation.ownerId) return false;

    await cloudinary.uploader.destroy(publicId, { resource_type: 'image', invalidate: true });
    const reservationEventId = reservation.eventId || legacyEventId(reservation.ownerId);
    const event = await resolveOwnedEvent(reservation.ownerId, reservationEventId);
    if (event.error) return false;
    await db.runTransaction(async transaction => {
      const [freshReservation, eventDoc] = await Promise.all([
        transaction.get(reservationRef),
        transaction.get(event.ref)
      ]);
      if (!freshReservation.exists || freshReservation.data().status !== 'pending') return;
      transaction.update(reservationRef, {
        status: 'failed',
        failedAt: admin.firestore.FieldValue.serverTimestamp(),
        orphanCleanupAttempted: true
      });
      if (eventDoc.exists) {
        const pendingField = event.legacy ? 'pending_upload_count' : 'pendingUploadCount';
        const pendingCount = Math.max(0, Number(eventDoc.data()[pendingField]) || 0);
        const mediaKind = reservation.mediaKind || uploadMediaKind(reservation.fileType);
        const update = { [pendingField]: Math.max(0, pendingCount - 1) };
        if (!event.legacy) update[mediaKind === 'video' ? 'pendingVideoCount' : 'pendingPhotoCount'] = Math.max(0, Number(eventDoc.data()[mediaKind === 'video' ? 'pendingVideoCount' : 'pendingPhotoCount'] || 0) - 1);
        transaction.update(event.ref, update);
      }
    });
    return true;
  } catch (cleanupError) {
    console.error('❌ Expected upload orphan cleanup failed:', cleanupError.message);
    return false;
  }
}

// ==================== SAVE UPLOAD RECORD ====================
// Finalization trusts Cloudinary's server-side asset record, not browser-supplied metadata.
app.post('/api/save-upload', requireUploadPrincipal, async (req, res) => {
  let cleanupContext = null;
  try {
    const reservationId = normalizeDocumentId(req.body.reservationId);
    const publicId = normalizeText(req.body.publicId, 300, { required: true });
    if (!reservationId || !publicId) {
      return res.status(400).json({ error: 'Invalid upload finalization details' });
    }

    const reservationRef = db.collection('pending_uploads').doc(reservationId);
    const reservationDoc = await reservationRef.get();
    if (!reservationDoc.exists) return res.status(404).json({ error: 'Upload reservation not found' });

    const reservation = reservationDoc.data();
    const event = await eventForUploadRequest(req);
    if (event.error) return res.status(event.statusCode).json({ error: event.error });
    if (!principalMatchesReservation(req.uploadPrincipal, reservation)) {
      return res.status(403).json({ error: 'Upload reservation does not belong to this gallery' });
    }
    if (reservation.status !== 'pending') {
      return res.status(409).json({ error: 'Upload reservation has already been used' });
    }
    const reservationExpiry = toDate(reservation.expiresAt);
    if (!reservationExpiry || reservationExpiry <= new Date()) {
      return res.status(410).json({ error: 'Upload reservation has expired' });
    }
    if (publicId !== reservation.expectedPublicId) {
      return res.status(400).json({ error: 'Cloudinary asset does not match upload reservation' });
    }

    cleanupContext = { reservationRef, reservation, publicId };
    const resource = await cloudinary.api.resource(publicId, { resource_type: 'image' });
    if (
      resource.public_id !== reservation.expectedPublicId ||
      typeof resource.secure_url !== 'string' ||
      !resource.secure_url.startsWith('https://') ||
      !Number.isSafeInteger(resource.bytes) ||
      resource.bytes <= 0 ||
      resource.bytes > MAX_UPLOAD_BYTES ||
      !cloudinaryTypeMatches(reservation.fileType, resource)
    ) {
      const error = new Error('Cloudinary asset failed upload verification');
      error.statusCode = 400;
      throw error;
    }

    const uploadId = crypto.randomBytes(18).toString('base64url');
    const uploadRef = db.collection('uploads').doc(uploadId);
    const counterRef = event.ref;

    await db.runTransaction(async transaction => {
      const [freshReservation, eventDoc] = await Promise.all([
        transaction.get(reservationRef),
        transaction.get(counterRef)
      ]);
      if (!freshReservation.exists || freshReservation.data().status !== 'pending') {
        const error = new Error('Upload reservation has already been used');
        error.statusCode = 409;
        throw error;
      }
      const currentEvent = eventDoc.exists
        ? (event.legacy ? legacyEventFromUser(reservation.ownerId, eventDoc.data()) : eventDoc.data())
        : null;
      if (!currentEvent || eventUnavailableReason(currentEvent)) {
        const error = new Error('Event is no longer accepting uploads');
        error.statusCode = 403;
        throw error;
      }

      const pendingField = event.legacy ? 'pending_upload_count' : 'pendingUploadCount';
      const uploadCountField = event.legacy ? null : 'uploadCount';
      const pendingCount = Math.max(0, Number(eventDoc.data()[pendingField]) || 0);
      transaction.set(uploadRef, {
        userId: reservation.ownerId,
        eventId: event.id,
        url: resource.secure_url,
        publicId: resource.public_id,
        name: reservation.fileName,
        type: reservation.fileType,
        size: resource.bytes,
        source: 'cloudinary',
        uploadedBy: reservation.principalType,
        uploadedAt: admin.firestore.FieldValue.serverTimestamp(),
        timestamp: Date.now()
      });
      transaction.update(reservationRef, {
        status: 'committed',
        uploadId,
        committedAt: admin.firestore.FieldValue.serverTimestamp()
      });
      const counterUpdate = { [pendingField]: Math.max(0, pendingCount - 1) };
      if (uploadCountField) {
        counterUpdate[uploadCountField] = Math.max(0, Number(eventDoc.data().uploadCount) || 0) + 1;
        const mediaKind = reservation.mediaKind || uploadMediaKind(reservation.fileType);
        counterUpdate[mediaKind === 'video' ? 'videoUploadCount' : 'photoUploadCount'] = Number(eventDoc.data()[mediaKind === 'video' ? 'videoUploadCount' : 'photoUploadCount'] || 0) + 1;
        counterUpdate[mediaKind === 'video' ? 'pendingVideoCount' : 'pendingPhotoCount'] = Math.max(0, Number(eventDoc.data()[mediaKind === 'video' ? 'pendingVideoCount' : 'pendingPhotoCount'] || 0) - 1);
      }
      transaction.update(counterRef, counterUpdate);
    });

    res.json({ success: true, uploadId });
  } catch (error) {
    console.error('❌ Save upload error:', error);
    if (cleanupContext) {
      await cleanupExpectedOrphan(
        cleanupContext.reservationRef,
        cleanupContext.reservation,
        cleanupContext.publicId
      );
    }
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    sendInternalError(res, 'Unable to save upload');
  }
});

// ==================== DELETE UPLOAD ====================
app.delete('/api/delete-upload', requireAuth, async (req, res) => {
  try {
    const uploadId = normalizeDocumentId(req.body.uploadId);
    const ownerId = req.user.uid;

    if (!uploadId) {
      return res.status(400).json({ error: 'Invalid upload ID' });
    }

    // Verify the upload belongs to this user
    const uploadDoc = await db.collection('uploads').doc(uploadId).get();
    if (!uploadDoc.exists) {
      return res.status(403).json({ error: 'Unauthorized' });
    }
    const upload = uploadDoc.data();
    const uploadEventId = upload.eventId || legacyEventId(upload.userId);
    const requestedEventId = req.body.eventId || uploadEventId;
    if (requestedEventId !== uploadEventId) return res.status(403).json({ error: 'Unauthorized' });
    const event = await resolveOwnedEvent(ownerId, requestedEventId);
    if (event.error || upload.userId !== ownerId) return res.status(403).json({ error: 'Unauthorized' });

    // Delete from Cloudinary
    const storedPublicId = uploadDoc.data().publicId;
    if (!storedPublicId) {
      return res.status(409).json({ error: 'Upload has no associated Cloudinary asset' });
    }

    await cloudinary.uploader.destroy(storedPublicId);

    // Delete from Firestore
    await db.collection('uploads').doc(uploadId).delete();
    if (!event.legacy) {
      await db.runTransaction(async transaction => {
        const eventDoc = await transaction.get(event.ref);
        if (eventDoc.exists) {
          transaction.update(event.ref, { uploadCount: Math.max(0, Number(eventDoc.data().uploadCount) || 0) - 1 });
        }
      });
    }

    res.json({ success: true });

  } catch (error) {
    console.error('❌ Delete upload error:', error);
    sendInternalError(res, 'Unable to delete upload');
  }
});

// ==================== OWNER GALLERY ARCHIVE ====================
app.get('/api/gallery/download', requireAuth, downloadLimiter, async (req, res) => {
  try {
    const ownerId = req.user.uid;
    const event = await resolveOwnedEvent(ownerId, req.query.eventId);
    if (event.error) return res.status(event.statusCode).json({ error: event.error });
    if (!event.legacy && !zipDownloadAllowed(event.data || {})) return res.status(403).json({ error: 'ZIP downloads are not included in this package' });
    await releaseExpiredReservations(event);
    const uploadsSnap = event.legacy
      ? await db.collection('uploads').where('userId', '==', ownerId).get()
      : await db.collection('uploads').where('eventId', '==', event.id).get();
    if (uploadsSnap.size === 0) return res.status(404).json({ error: 'Gallery has no media to download' });
    if (uploadsSnap.size > MAX_ARCHIVE_FILES) {
      return res.status(413).json({ error: `Gallery archive is limited to ${MAX_ARCHIVE_FILES} files` });
    }

    const assets = [];
    let totalBytes = 0;
    for (const [index, uploadDoc] of uploadsSnap.docs.entries()) {
      const upload = uploadDoc.data();
      const publicId = normalizeText(upload.publicId, 300, { required: true });
      const ownerFolder = `${mediaFolder(ownerId, event.id, { legacy: event.legacy })}/`;
      const archivedOwnerFolder = `${mediaFolder(ownerId, event.id, { legacy: event.legacy, archived: true })}/`;
      if (!publicId || (!publicId.startsWith(ownerFolder) && !publicId.startsWith(archivedOwnerFolder))) {
        return res.status(409).json({ error: 'Gallery contains an invalid media record' });
      }

      const resourceType = String(upload.type || '').startsWith('video') ? 'video' : 'image';
      const resource = await cloudinary.api.resource(publicId, { resource_type: resourceType });
      let resourceUrl = null;
      try {
        if (typeof resource.secure_url === 'string') resourceUrl = new URL(resource.secure_url);
      } catch {
        resourceUrl = null;
      }
      if (
        resource.public_id !== publicId ||
        !resourceUrl ||
        resourceUrl.protocol !== 'https:' ||
        resourceUrl.hostname !== 'res.cloudinary.com' ||
        !Number.isSafeInteger(resource.bytes) ||
        resource.bytes <= 0
      ) {
        return res.status(409).json({ error: 'Gallery contains unverifiable media' });
      }
      totalBytes += resource.bytes;
      if (totalBytes > MAX_ARCHIVE_BYTES) {
        return res.status(413).json({ error: 'Gallery archive exceeds the 500MB download limit' });
      }
      assets.push({
        url: resourceUrl.href,
        name: `${String(index + 1).padStart(3, '0')}-${safeArchiveName(upload.name, uploadDoc.id, resource.format)}`
      });
    }

    res.status(200);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="gallery.zip"');
    res.setHeader('Cache-Control', 'private, no-store');
    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('warning', error => console.warn('⚠️ Gallery archive warning:', error.message));
    archive.on('error', error => {
      console.error('❌ Gallery archive stream error:', error.message);
      if (!res.destroyed) res.destroy(error);
    });
    archive.pipe(res);

    for (const asset of assets) {
      const mediaResponse = await fetch(asset.url, { redirect: 'error' });
      if (!mediaResponse.ok || !mediaResponse.body) {
        throw new Error('Unable to retrieve gallery media');
      }
      archive.append(Readable.fromWeb(mediaResponse.body), { name: asset.name });
    }
    await archive.finalize();
  } catch (error) {
    console.error('❌ Gallery download error:', error);
    if (!res.headersSent) return sendInternalError(res, 'Unable to prepare gallery archive');
    if (!res.destroyed) res.destroy(error);
  }
});

// ==================== FREE PLAN REGISTRATION ====================
app.post('/api/register', registrationLimiter, async (req, res) => {
  const email = normalizeEmail(req.body.email);
  const password = normalizePassword(req.body.password);
  const plan = normalizePlan(req.body.plan, PUBLIC_PLANS);
  const eventName = normalizeText(req.body.eventName, 120);

  if (!email || !password || !plan || eventName === null) {
    return res.status(400).json({ error: 'Invalid registration details' });
  }

  if (plan !== 'free') {
    return res.status(400).json({ error: 'This endpoint is only for the free plan' });
  }

  try {
    try {
      await admin.auth().getUserByEmail(email);
      return res.status(409).json({ error: 'An account with this email already exists' });
    } catch (notFoundErr) {
      if (notFoundErr.code !== 'auth/user-not-found') {
        throw notFoundErr;
      }
    }

    const newUser = await admin.auth().createUser({ email, password, emailVerified: false });
    const userId = newUser.uid;
    console.log(`✅ New free user created: ${email}`);

    const eventId = crypto.randomBytes(18).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    await db.collection('users').doc(userId).set({
      email,
      createdAt: admin.firestore.Timestamp.fromDate(now),
      defaultEventId: eventId,
      isAdmin: false
    }, { merge: true });
    await db.collection('events').doc(eventId).create({
      ownerId: userId,
      name: eventName || 'My Event',
      status: 'active',
      planId: 'free',
      photoQuota: PLAN_CATALOGUE.free.photoQuota,
      uploadCount: 0,
      pendingUploadCount: 0,
      createdAt: admin.firestore.Timestamp.fromDate(now),
      updatedAt: admin.firestore.Timestamp.fromDate(now),
      expiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
      entitlementId: `free_${userId}`
    });

    res.json({ success: true, userId, eventId });

  } catch (error) {
    console.error('❌ Free registration error:', error);
    sendInternalError(res, 'Unable to create account');
  }
});

// ==================== SERVER-OWNED CHECKOUTS / RAZORPAY ====================
function razorpayReady() {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET && process.env.RAZORPAY_WEBHOOK_SECRET);
}

async function razorpayPlan(planId, allowDisabledAcceptance = false) {
  const catalogue = await getCommercialPlan('in', planId);
  if (!catalogue || (!catalogue.enabled && !allowDisabledAcceptance) || !Number.isSafeInteger(catalogue.priceMinor) || catalogue.priceMinor < 1) return null;
  const acceptancePrice = planId === 'personal' && allowDisabledAcceptance && Number.isSafeInteger(catalogue.acceptancePriceMinor) && catalogue.acceptancePriceMinor > 0 ? catalogue.acceptancePriceMinor : catalogue.priceMinor;
  return { id: planId, amountPaise: acceptancePrice, photoQuota: catalogue.photoQuota, activeDays: catalogue.retentionDays };
}

function razorpaySignature(orderId, paymentId) {
  return crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET || '').update(`${orderId}|${paymentId}`).digest('hex');
}

function razorpayWebhookSignature(rawBody) {
  return crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET || '').update(rawBody).digest('hex');
}

async function confirmRazorpayCapture(order, paymentId) {
  const response = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, { headers: { Authorization: `Basic ${Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64')}` }, signal: AbortSignal.timeout(10000) });
  if (!response.ok) return false;
  const payment = await response.json();
  return payment.order_id === order.id && payment.amount === order.amountPaise && payment.currency === 'INR' && payment.status === 'captured';
}

async function activateRazorpayOrder(order, paymentId, req) {
  const orderRef = db.collection('razorpay_orders').doc(order.id);
  const paymentRef = db.collection('payments').doc(`rzp_${order.id}`);
  const userEmail = normalizeEmail(order.email);
  let user;
  try { user = await admin.auth().getUserByEmail(userEmail); }
  catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
    user = await admin.auth().createUser({ email: userEmail, emailVerified: false });
  }
  const eventId = crypto.randomBytes(18).toString('base64url');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + order.activeDays * 86400000);
  await db.runTransaction(async transaction => {
    const fresh = await transaction.get(orderRef);
    if (!fresh.exists || fresh.data().status === 'completed') return;
    const userRef = db.collection('users').doc(user.uid);
    const eventRef = db.collection('events').doc(eventId);
    transaction.set(userRef, { email: userEmail, defaultEventId: eventId, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    transaction.create ? transaction.create(eventRef, { ownerId: user.uid, name: order.eventName, status: 'active', market: 'in', environment: APP_ENV, planId: order.planId, photoQuota: order.photoQuota, uploadCount: 0, pendingUploadCount: 0, entitlementId: order.id, createdAt: admin.firestore.Timestamp.fromDate(now), updatedAt: admin.firestore.FieldValue.serverTimestamp(), expiresAt: admin.firestore.Timestamp.fromDate(expiresAt) }) : transaction.set(eventRef, { ownerId: user.uid, name: order.eventName, status: 'active', market: 'in', environment: APP_ENV, planId: order.planId, photoQuota: order.photoQuota, uploadCount: 0, pendingUploadCount: 0, entitlementId: order.id, createdAt: admin.firestore.Timestamp.fromDate(now), updatedAt: admin.firestore.FieldValue.serverTimestamp(), expiresAt: admin.firestore.Timestamp.fromDate(expiresAt) });
    transaction.set(paymentRef, { reference: order.id, provider: 'razorpay', providerPaymentId: paymentId, email: userEmail, amount: order.amountPaise, currency: 'INR', status: 'success', userId: user.uid, eventId, plan: order.planId, createdAt: admin.firestore.FieldValue.serverTimestamp() });
    transaction.update(orderRef, { status: 'completed', paymentId, userId: user.uid, eventId, completedAt: admin.firestore.FieldValue.serverTimestamp() });
  });
  return eventId;
}

app.post('/api/razorpay/orders', requireRazorpayAcceptanceAccount, checkoutLimiter, async (req, res) => {
  if (requestMarket(req) !== 'in') return res.status(409).json({ error: 'Razorpay is only available for India' });
  const acceptanceOverride = Boolean(process.env.RAZORPAY_ACCEPTANCE_UID && req.user?.uid === process.env.RAZORPAY_ACCEPTANCE_UID);
  if (!acceptanceOverride && !(await paymentChannelReady('in', 'retail'))) return res.status(503).json({ error: 'India checkout is not yet enabled' });
  if (!razorpayReady()) return res.status(503).json({ error: 'India checkout is not configured' });
  const email = normalizeEmail(req.body.email); const rawCustomerName = normalizeText(req.body.customerName, 120, { required: true }); const customerName = rawCustomerName && rawCustomerName.replace(/\s+/g, ' '); const addressLine1 = normalizeText(req.body.addressLine1, 100, { required: true }); const addressLine2 = normalizeText(req.body.addressLine2, 100); const city = normalizeText(req.body.city, 50, { required: true }); const state = normalizeText(req.body.state, 50, { required: true }); const zipcode = typeof req.body.zipcode === 'string' && /^\d{6}$/.test(req.body.zipcode.trim()) ? req.body.zipcode.trim() : null; const planId = normalizePlan(req.body.plan, CANONICAL_PAID_PLANS); const eventName = normalizeText(req.body.eventName, 120); const plan = planId && await razorpayPlan(planId, acceptanceOverride);
  if (!email || customerName === null || addressLine1 === null || city === null || state === null || !zipcode || !plan || eventName === null) return res.status(400).json({ error: customerName === null ? 'Customer name is required' : 'Complete Indian billing address is required' });
  try {
    const response = await fetch('https://api.razorpay.com/v1/orders', { method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64')}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ amount: plan.amountPaise, currency: 'INR', receipt: crypto.randomBytes(16).toString('hex'), customer_details: { name: customerName, shipping_address: { line1: addressLine1, ...(addressLine2 ? { line2: addressLine2 } : {}), city, state, country: 'IND', zipcode } }, notes: { description: 'Digital event photo sharing service' } }), signal: AbortSignal.timeout(10000) });
    if (!response.ok) { const providerError = await response.json().catch(() => ({})); console.error('Razorpay order rejected', { status: response.status, code: providerError.error?.code || null, reason: providerError.error?.reason || null, description: providerError.error?.description || null, field: providerError.error?.field || null }); return res.status(502).json({ error: 'Unable to create payment order' }); }
    const providerOrder = await response.json(); if (!providerOrder.id || providerOrder.amount !== plan.amountPaise || providerOrder.currency !== 'INR') return res.status(502).json({ error: 'Invalid payment order response' });
    await db.collection('razorpay_orders').doc(providerOrder.id).create({ id: providerOrder.id, email, customerName, eventName: eventName || 'My Event', planId, amountPaise: plan.amountPaise, photoQuota: plan.photoQuota, activeDays: plan.activeDays, status: 'pending', market: 'in', createdAt: admin.firestore.FieldValue.serverTimestamp() });
    res.status(201).json({ orderId: providerOrder.id, amount: plan.amountPaise, currency: 'INR', keyId: process.env.RAZORPAY_KEY_ID });
  } catch (error) { console.error('Razorpay order error:', error.message); sendInternalError(res, 'Unable to create payment order'); }
});

app.post('/api/razorpay/verify', paymentStatusLimiter, async (req, res) => {
  if (!razorpayReady()) return res.status(503).json({ error: 'India checkout is not configured' });
  const orderId = normalizePaymentId(req.body.orderId); const paymentId = normalizePaymentId(req.body.paymentId); const signature = String(req.body.signature || '');
  if (!orderId || !paymentId || !/^[a-f0-9]{64}$/.test(signature)) return res.status(400).json({ error: 'Invalid payment verification' });
  try { const ref = db.collection('razorpay_orders').doc(orderId); const snap = await ref.get(); if (!snap.exists || snap.data().status !== 'pending') return res.status(409).json({ error: 'Payment order unavailable' }); if (!timingSafeTextEqual(signature, razorpaySignature(orderId, paymentId))) return res.status(400).json({ error: 'Invalid payment signature' }); if (!(await confirmRazorpayCapture(snap.data(), paymentId))) return res.status(402).json({ error: 'Payment was not captured' }); const eventId = await activateRazorpayOrder(snap.data(), paymentId, req); res.json({ status: 'completed', eventId }); }
  catch (error) { console.error('Razorpay verification error:', error.message); sendInternalError(res, 'Unable to verify payment'); }
});

app.post('/api/razorpay/webhook', async (req, res) => {
  if (!razorpayReady()) return res.status(503).send('Razorpay is not configured');
  const supplied = String(req.headers['x-razorpay-signature'] || ''); const raw = req.rawBody || Buffer.from('');
  if (!supplied || !timingSafeTextEqual(supplied, razorpayWebhookSignature(raw))) return res.status(400).send('Invalid signature');
  try { const body = JSON.parse(raw.toString('utf8')); const payment = body.payload?.payment?.entity; if (!payment?.order_id || body.event !== 'payment.captured') return res.status(200).send('OK'); const ref = db.collection('razorpay_orders').doc(normalizePaymentId(payment.order_id)); const snap = await ref.get(); if (!snap.exists) return res.status(404).send('Unknown order'); if (snap.data().status === 'completed') return res.status(200).send('OK'); if (payment.amount !== snap.data().amountPaise || payment.currency !== 'INR' || payment.status !== 'captured') return res.status(400).send('Payment mismatch'); await activateRazorpayOrder(snap.data(), normalizePaymentId(payment.id), req); return res.status(200).send('OK'); }
  catch (error) { console.error('Razorpay webhook error:', error.message); return res.status(500).send('Webhook processing failed'); }
});

// ==================== SERVER-OWNED CHECKOUTS / PAYFAST ====================
function payFastEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, '+');
}

function payFastParameterString(fields) {
  return Object.entries(fields)
    .filter(([key, value]) => key !== 'signature' && value !== '' && value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${payFastEncode(value)}`)
    .join('&');
}

function payFastSignature(fields) {
  const passphrase = process.env.PAYFAST_PASSPHRASE || '';
  const base = payFastParameterString(fields);
  const signed = passphrase
    ? `${base}&passphrase=${payFastEncode(passphrase)}`
    : base;
  return crypto.createHash('md5').update(signed).digest('hex');
}

function timingSafeTextEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function requireCron(req, res, next) {
  const configuredSecret = process.env.CRON_SECRET;
  const authorization = req.headers.authorization || '';
  if (!configuredSecret || !authorization.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const suppliedSecret = authorization.slice(7).trim();
  if (!timingSafeTextEqual(suppliedSecret, configuredSecret)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  return next();
}

function amountToCents(value) {
  if (typeof value !== 'string' || !/^\d{1,9}(?:\.\d{2})$/.test(value)) return null;
  const [rands, cents] = value.split('.');
  const amount = Number(rands) * 100 + Number(cents);
  return Number.isSafeInteger(amount) ? amount : null;
}

function checkoutCapabilityMatches(checkout, capability) {
  if (typeof capability !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(capability)) return false;
  const actualHash = crypto.createHash('sha256').update(capability).digest('hex');
  return timingSafeTextEqual(actualHash, checkout.statusCapabilityHash);
}

async function validatePayFastNotification(fields) {
  const validationUrl = process.env.PAYFAST_VALIDATION_URL || 'https://www.payfast.co.za/eng/query/validate';
  const response = await fetch(validationUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: payFastParameterString(fields),
    signal: AbortSignal.timeout(10000)
  });
  return response.ok && (await response.text()).trim() === 'VALID';
}

async function sendAccountAccessEmail(email, existingAccount) {
  const link = await admin.auth().generatePasswordResetLink(email, { url: `${FRONTEND_PUBLIC_URL}/dashboard.html` });
  const subject = existingAccount ? 'Your Fotoji gallery payment is complete' : 'Set up your Fotoji password';
  await sendEmail(email, subject, `
    <div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:2rem;">
      <h2 style="color:#2563eb;">Your gallery is ready</h2>
      <p style="color:#4b5563;">${existingAccount ? 'Your existing account has been activated.' : 'Create a password to access your new account.'}</p>
      <a href="${escapeHtml(link)}" style="display:inline-block;background:#7c3aed;color:white;padding:0.9rem 2rem;border-radius:10px;text-decoration:none;font-weight:700;">${existingAccount ? 'Reset password if needed' : 'Set up password'}</a>
    </div>
  `);
}

app.post('/api/checkouts', checkoutLimiter, async (req, res) => {
  const email = normalizeEmail(req.body.email);
  const planId = normalizePlan(req.body.plan, CANONICAL_PAID_PLANS);
  const eventName = normalizeText(req.body.eventName, 120);
  if (!email || !planId || eventName === null) {
    return res.status(400).json({ error: 'Invalid checkout details' });
  }
  if (requestMarket(req) === 'in') {
    return res.status(409).json({ error: 'Paid packages are not yet available in India' });
  }
  const merchantId = process.env.PAYFAST_MERCHANT_ID;
  const merchantKey = process.env.PAYFAST_MERCHANT_KEY;
  const acceptanceOverride = await isPayFastAcceptanceUser(req);
  if (!(await paymentChannelReady('za', 'retail')) && !acceptanceOverride) return res.status(503).json({ error: merchantId && merchantKey ? 'South African checkout is not yet enabled' : 'Checkout is not configured' });
  if (!merchantId || !merchantKey || !FRONTEND_PUBLIC_URL || !BACKEND_PUBLIC_URL) {
    return res.status(503).json({ error: 'Checkout is not configured' });
  }

  try {
    const plan = await getCommercialPlan('za', planId);
    if (!plan || (plan.enabled !== true && !acceptanceOverride)) return res.status(409).json({ error: 'Package unavailable' });
    const configuredAcceptancePrice = Number(process.env.PAYFAST_ACCEPTANCE_PRICE_MINOR || 100);
    const acceptancePriceMinor = acceptanceOverride && Number.isSafeInteger(configuredAcceptancePrice) && configuredAcceptancePrice > 0
      ? configuredAcceptancePrice : plan.priceMinor;
    const checkoutId = crypto.randomBytes(24).toString('base64url');
    const capability = crypto.randomBytes(32).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30 * 60 * 1000);
    const returnParams = new URLSearchParams({ checkout: checkoutId, capability });
    const checkoutFrontendUrl = publicUrlForMarket('za');
    const checkoutRef = db.collection('checkouts').doc(checkoutId);
    await checkoutRef.create({
      email,
      planId,
      expectedAmountCents: acceptancePriceMinor,
      photoQuota: plan.photoQuota,
      videoQuota: plan.videoQuota,
      zipEnabled: plan.zipEnabled !== false,
      maxPhotoSizeBytes: plan.maxPhotoSizeBytes,
      maxVideoSizeBytes: plan.maxVideoSizeBytes,
      activeDays: plan.retentionDays,
      eventName: eventName || 'My Event',
      merchantId,
      statusCapabilityHash: crypto.createHash('sha256').update(capability).digest('hex'),
      status: 'pending',
      createdAt: admin.firestore.Timestamp.fromDate(now),
      expiresAt: admin.firestore.Timestamp.fromDate(expiresAt)
    });

    const fields = {
      merchant_id: merchantId,
      merchant_key: merchantKey,
      return_url: `${checkoutFrontendUrl}/payment-return.html?${returnParams}`,
      cancel_url: `${checkoutFrontendUrl}/payment-return.html?${returnParams}&cancelled=1`,
      notify_url: `${BACKEND_PUBLIC_URL}/api/payfast-notify`,
      m_payment_id: checkoutId,
      amount: (acceptancePriceMinor / 100).toFixed(2),
      item_name: `Fotoji ${plan.name} plan`,
      email_address: email
    };
    fields.signature = payFastSignature(fields);
    res.status(201).json({
      checkoutId,
      capability,
      expiresAt: expiresAt.toISOString(),
      processUrl: process.env.PAYFAST_PROCESS_URL || 'https://www.payfast.co.za/eng/process',
      fields
    });
  } catch (error) {
    console.error('❌ Checkout creation error:', error);
    sendInternalError(res, 'Unable to create checkout');
  }
});

app.post('/api/payfast-notify', async (req, res) => {
  if (!req.body || Object.keys(req.body).length === 0) return res.status(400).send('Invalid ITN');
  if (!process.env.PAYFAST_MERCHANT_ID) return res.status(503).send('PayFast is not configured');
  const signature = req.body.signature;
  const expectedSignature = payFastSignature(req.body);
  if (!timingSafeTextEqual(signature, expectedSignature)) return res.status(400).send('Invalid signature');
  if (!timingSafeTextEqual(String(req.body.merchant_id || ''), String(process.env.PAYFAST_MERCHANT_ID || ''))) {
    return res.status(400).send('Invalid merchant');
  }

  const checkoutId = normalizePaymentId(req.body.m_payment_id);
  if (!checkoutId) return res.status(400).send('Invalid checkout');
  try {
    if (checkoutId.startsWith('partner_')) {
      const partnerRef = db.collection('partner_checkouts').doc(checkoutId);
      const partnerDoc = await partnerRef.get();
      if (!partnerDoc.exists) return res.status(404).send('Unknown checkout');
      const partner = partnerDoc.data();
      if (partner.merchantId !== process.env.PAYFAST_MERCHANT_ID || amountToCents(req.body.amount_gross) !== partner.amountMinor) return res.status(400).send('Payment mismatch');
      if (req.body.payment_status !== 'COMPLETE' || !(await validatePayFastNotification(req.body))) return res.status(400).send('Validation failed');
      if (partner.status === 'completed') return res.status(200).send('OK');
      if ((toDate(partner.expiresAt) || new Date(0)) <= new Date()) return res.status(410).send('Checkout expired');
      const entitlementRef = db.collection('partner_entitlements').doc(`pf_${checkoutId}`);
      const paymentRef = db.collection('payments').doc(checkoutId);
      await db.runTransaction(async transaction => {
        const fresh = await transaction.get(partnerRef);
        if (!fresh.exists || fresh.data().status !== 'pending') return;
        transaction.create(entitlementRef, { partnerId: partner.partnerId, market: 'za', planId: partner.planId, status: 'available', paymentReference: checkoutId, createdAt: admin.firestore.FieldValue.serverTimestamp() });
        transaction.create(paymentRef, { checkoutId, partnerId: partner.partnerId, market: 'za', planId: partner.planId, provider: 'payfast', amountMinor: partner.amountMinor, currency: 'ZAR', status: 'success', paymentId: normalizeText(req.body.pf_payment_id, 100) || null, createdAt: admin.firestore.FieldValue.serverTimestamp() });
        transaction.update(partnerRef, { status: 'completed', paymentId: normalizeText(req.body.pf_payment_id, 100) || null, entitlementId: entitlementRef.id, completedAt: admin.firestore.FieldValue.serverTimestamp() });
      });
      return res.status(200).send('OK');
    }
    const checkoutRef = db.collection('checkouts').doc(checkoutId);
    const checkoutDoc = await checkoutRef.get();
    if (!checkoutDoc.exists) return res.status(404).send('Unknown checkout');
    const checkout = checkoutDoc.data();
    if (['cancelled', 'failed', 'expired'].includes(checkout.status)) return res.status(409).send('Checkout unavailable');
    if (req.body.payment_status !== 'COMPLETE') return res.status(400).send('Payment incomplete');
    if (amountToCents(req.body.amount_gross) !== checkout.expectedAmountCents) {
      return res.status(400).send('Amount mismatch');
    }
    if (!(await validatePayFastNotification(req.body))) return res.status(400).send('Validation failed');
    if (checkout.status === 'completed') return res.status(200).send('OK');
    const checkoutExpiry = toDate(checkout.expiresAt);
    if (!checkoutExpiry || checkoutExpiry <= new Date()) {
      await checkoutRef.update({ status: 'expired', expiredAt: admin.firestore.FieldValue.serverTimestamp() });
      return res.status(410).send('Checkout expired');
    }
    const now = new Date();
    const activationExpiresAt = new Date(now.getTime() + checkout.activeDays * 24 * 60 * 60 * 1000);
    const proposedEventId = crypto.randomBytes(18).toString('base64url');
    await db.runTransaction(async transaction => {
      const fresh = await transaction.get(checkoutRef);
      if (fresh.data().status === 'pending') {
        transaction.update(checkoutRef, {
          status: 'paid',
          paidAt: admin.firestore.Timestamp.fromDate(now),
          activationExpiresAt: admin.firestore.Timestamp.fromDate(activationExpiresAt),
          eventId: proposedEventId,
          payFastPaymentId: normalizeText(req.body.pf_payment_id, 100) || null
        });
      } else if (['paid', 'provisioning'].includes(fresh.data().status) && !fresh.data().eventId) {
        transaction.update(checkoutRef, { eventId: proposedEventId });
      }
    });
    await checkoutRef.update({ status: 'provisioning', provisioningAt: admin.firestore.FieldValue.serverTimestamp() });
    const provisioningCheckoutDoc = await checkoutRef.get();
    const provisionedEventId = provisioningCheckoutDoc.data().eventId;
    if (!normalizeDocumentId(provisionedEventId)) throw new Error('Checkout event provisioning state is invalid');

    let firebaseUser;
    let existingAccount = true;
    try {
      firebaseUser = await admin.auth().getUserByEmail(checkout.email);
    } catch (error) {
      if (error.code !== 'auth/user-not-found') throw error;
      existingAccount = false;
      firebaseUser = await admin.auth().createUser({ email: checkout.email, emailVerified: false });
    }

    const userRef = db.collection('users').doc(firebaseUser.uid);
    const paymentRef = db.collection('payments').doc(checkoutId);
    const eventRef = db.collection('events').doc(provisionedEventId);
    const entitlementRef = db.collection('event_entitlements').doc(checkoutId);
    await db.runTransaction(async transaction => {
      const [freshCheckout, currentUserDoc, currentEventDoc] = await Promise.all([
        transaction.get(checkoutRef),
        transaction.get(userRef),
        transaction.get(eventRef)
      ]);
      if (freshCheckout.data().status === 'completed') return;
      const currentCheckout = freshCheckout.data();
      const userUpdate = {
        email: checkout.email,
        defaultEventId: provisionedEventId,
        paymentCheckoutId: checkoutId,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      };
      if (!currentUserDoc.exists) {
        userUpdate.createdAt = admin.firestore.FieldValue.serverTimestamp();
        userUpdate.isAdmin = false;
      }
      transaction.set(userRef, userUpdate, { merge: true });
      if (!currentEventDoc.exists) {
        transaction.set(eventRef, {
          ownerId: firebaseUser.uid,
          name: checkout.eventName,
          status: 'active',
          market: requestMarket(req),
          environment: APP_ENV,
          planId: checkout.planId,
          photoQuota: checkout.photoQuota,
          videoQuota: checkout.videoQuota || 0,
          zipEnabled: checkout.zipEnabled !== false,
          maxPhotoSizeBytes: checkout.maxPhotoSizeBytes || INITIAL_MEDIA_LIMITS.maxPhotoSizeBytes,
          maxVideoSizeBytes: checkout.maxVideoSizeBytes || INITIAL_MEDIA_LIMITS.maxVideoSizeBytes,
          uploadCount: 0,
          pendingUploadCount: 0,
          entitlementId: checkoutId,
          paymentCheckoutId: checkoutId,
          createdAt: currentCheckout.paidAt,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          expiresAt: currentCheckout.activationExpiresAt
        });
      }
      transaction.set(entitlementRef, {
        ownerId: firebaseUser.uid,
        checkoutId,
        planId: checkout.planId,
        photoQuota: checkout.photoQuota,
        activeDays: checkout.activeDays,
        status: 'consumed',
        eventId: provisionedEventId,
        consumedAt: admin.firestore.FieldValue.serverTimestamp()
      });
      transaction.set(paymentRef, {
        reference: checkoutId,
        email: checkout.email,
        amount: checkout.expectedAmountCents,
        status: 'success',
        userId: firebaseUser.uid,
        eventId: provisionedEventId,
        plan: checkout.planId,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });
      transaction.update(checkoutRef, {
        status: 'completed',
        userId: firebaseUser.uid,
        eventId: provisionedEventId,
        completedAt: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    try {
      await sendAccountAccessEmail(checkout.email, existingAccount);
    } catch (emailError) {
      console.error('❌ Account access email failed:', emailError.message);
    }
    return res.status(200).send('OK');
  } catch (error) {
    console.error('❌ PayFast ITN processing error:', error.message);
    return res.status(500).send('Server error');
  }
});

app.post('/api/checkouts/status', paymentStatusLimiter, async (req, res) => {
  const checkoutId = normalizePaymentId(req.body.checkoutId);
  if (!checkoutId) return res.status(400).json({ error: 'Invalid checkout' });
  try {
    const checkoutDoc = await db.collection('checkouts').doc(checkoutId).get();
    if (!checkoutDoc.exists || !checkoutCapabilityMatches(checkoutDoc.data(), req.body.capability)) {
      return res.status(404).json({ error: 'Checkout not found' });
    }
    const checkout = checkoutDoc.data();
    if (checkout.status === 'pending' && toDate(checkout.expiresAt) <= new Date()) {
      await checkoutDoc.ref.update({ status: 'expired', expiredAt: admin.firestore.FieldValue.serverTimestamp() });
      checkout.status = 'expired';
    }
    res.json({
      status: checkout.status,
      plan: checkout.planId,
      accountReady: checkout.status === 'completed',
      setupRequired: checkout.status === 'completed'
    });
  } catch (error) {
    console.error('❌ Checkout status error:', error.message);
    sendInternalError(res, 'Unable to check checkout status');
  }
});

app.post('/api/checkouts/cancel', paymentStatusLimiter, async (req, res) => {
  const checkoutId = normalizePaymentId(req.body.checkoutId);
  if (!checkoutId) return res.status(400).json({ error: 'Invalid checkout' });
  try {
    const checkoutRef = db.collection('checkouts').doc(checkoutId);
    const checkoutDoc = await checkoutRef.get();
    if (!checkoutDoc.exists || !checkoutCapabilityMatches(checkoutDoc.data(), req.body.capability)) {
      return res.status(404).json({ error: 'Checkout not found' });
    }
    if (checkoutDoc.data().status === 'pending') {
      await checkoutRef.update({ status: 'cancelled', cancelledAt: admin.firestore.FieldValue.serverTimestamp() });
    }
    res.json({ status: checkoutDoc.data().status === 'pending' ? 'cancelled' : checkoutDoc.data().status });
  } catch (error) {
    console.error('❌ Checkout cancellation error:', error.message);
    sendInternalError(res, 'Unable to cancel checkout');
  }
});

app.post('/api/checkouts/access-link', paymentStatusLimiter, async (req, res) => {
  const checkoutId = normalizePaymentId(req.body.checkoutId);
  try {
    const checkoutDoc = checkoutId ? await db.collection('checkouts').doc(checkoutId).get() : null;
    if (!checkoutDoc?.exists || !checkoutCapabilityMatches(checkoutDoc.data(), req.body.capability)) {
      return res.status(404).json({ error: 'Checkout not found' });
    }
    if (checkoutDoc.data().status !== 'completed') return res.status(409).json({ error: 'Account is not ready' });
    await sendAccountAccessEmail(checkoutDoc.data().email, true);
    res.json({ success: true });
  } catch (error) {
    console.error('❌ Account access link error:', error.message);
    sendInternalError(res, 'Unable to send account access link');
  }
});

app.post('/api/complete-registration', paymentStatusLimiter, (req, res) => {
  res.status(410).json({ error: 'Password-based payment completion has been retired' });
});

app.get('/api/check-payment/:paymentId', paymentStatusLimiter, requireAuth, async (req, res) => {
  try {
    const paymentId = normalizePaymentId(req.params.paymentId);
    if (!paymentId) return res.status(400).json({ error: 'Invalid payment ID' });
    const doc = await db.collection('payments').doc(paymentId).get();
    if (!doc.exists) return res.json({ found: false });
    if (doc.data().userId !== req.user.uid) return res.status(403).json({ error: 'Unauthorized' });
    res.json({ found: true, status: doc.data().status });
  } catch (error) {
    console.error('❌ Check payment error:', error);
    sendInternalError(res, 'Unable to check payment status');
  }
});

// All administrative APIs require both a valid Firebase ID token and a
// server-side administrator check against the authenticated user's record.
app.use('/api/admin', requireAuth, requireAdmin);

app.get('/api/market-capabilities', async (req, res) => {
  const market = requestMarket(req) || 'za';
  const provider = market === 'in' ? 'razorpay' : 'payfast';
  const [retailEnabled, resellerEnabled] = await Promise.all([paymentChannelReady(market, 'retail'), paymentChannelReady(market, 'reseller')]);
  let acceptanceRetail = false;
  if (market === 'in' && process.env.RAZORPAY_ACCEPTANCE_UID && String(req.headers.authorization || '').startsWith('Bearer ')) {
    try { const token = await admin.auth().verifyIdToken(String(req.headers.authorization).slice(7)); acceptanceRetail = token.uid === process.env.RAZORPAY_ACCEPTANCE_UID; } catch { acceptanceRetail = false; }
  }
  const acceptanceCatalogue = acceptanceRetail ? await getCommercialPlan('in', 'personal') : null;
  const acceptancePriceMinor = acceptanceCatalogue && Number.isSafeInteger(acceptanceCatalogue.acceptancePriceMinor) ? acceptanceCatalogue.acceptancePriceMinor : null;
  res.json({ market, currency: MARKET_CONFIG[market]?.currency, paymentProvider: provider, checkoutEnabled: retailEnabled || acceptanceRetail, retailCheckoutEnabled: retailEnabled || acceptanceRetail, resellerCheckoutEnabled: resellerEnabled, ...(acceptancePriceMinor ? { acceptancePriceMinor } : {}) });
});

app.get('/api/catalogue', async (req, res) => {
  const market = requestMarket(req) || 'za';
  const plans = await Promise.all(Object.keys(PLAN_CATALOGUE).map(id => getCommercialPlan(market, id)));
  res.json({ market, currency: MARKET_CONFIG[market].currency, plans: plans.filter(Boolean).map(({ priceCents, ...plan }) => plan) });
});

// ==================== RESELLER PORTAL ====================
async function getPartner(uid) {
  const snapshot = await db.collection('partners').doc(uid).get();
  return snapshot.exists ? snapshot.data() : null;
}

function requireApprovedPartner(req, res, next) {
  getPartner(req.user.uid).then(partner => {
    if (!partner || partner.status !== 'approved') return res.status(403).json({ error: 'Approved partner account required' });
    req.partner = partner;
    next();
  }).catch(error => { console.error('Partner authorization error:', error.message); sendInternalError(res, 'Unable to verify partner access'); });
}

app.post('/api/partners/apply', requireAuth, async (req, res) => {
  const market = normalizeMarket(req.body.market) || requestMarket(req);
  const businessName = normalizeText(req.body.businessName, 160, { required: true });
  const contactName = normalizeText(req.body.contactName, 120, { required: true });
  const email = normalizeEmail(req.body.email) || normalizeEmail(req.user.email);
  const phone = normalizePhone(req.body.phone, market);
  const category = normalizeText(req.body.category, 80, { required: true });
  const website = normalizeText(req.body.website, 300);
  const social = normalizeText(req.body.social, 300);
  const address = normalizeText(req.body.address, 300);
  if (!market || !businessName || !contactName || !email || !phone || !category || req.body.acceptTerms !== true) {
    return res.status(400).json({ error: 'Valid partner details, market-specific phone and accepted terms are required' });
  }
  try {
    const ref = db.collection('partners').doc(req.user.uid);
    const existing = await ref.get();
    if (existing.exists && existing.data().status === 'approved') return res.status(409).json({ error: 'Partner account is already approved' });
    const now = admin.firestore.FieldValue.serverTimestamp();
    await ref.set({ businessName, contactName, email, phone, market, category, website, social, address, status: 'pending', termsAcceptedAt: now, termsVersion: PARTNER_TERMS_VERSION, updatedAt: now, ...(existing.exists ? {} : { createdAt: now }) }, { merge: true });
    res.status(existing.exists ? 200 : 201).json({ status: 'pending' });
  } catch (error) { console.error('Partner application error:', error.message); sendInternalError(res, 'Unable to submit partner application'); }
});

app.get('/api/partners/me', requireAuth, async (req, res) => {
  try {
    const partner = await getPartner(req.user.uid);
    res.json({ partner: partner ? { ...partner, uid: req.user.uid } : null });
  } catch (error) { console.error('Partner profile error:', error.message); sendInternalError(res, 'Unable to load partner profile'); }
});

app.post('/api/partners/terms/accept', requireAuth, async (req, res) => {
  if (req.body.version !== PARTNER_TERMS_VERSION) return res.status(400).json({ error: 'Current partner terms version is required' });
  try { await db.collection('partners').doc(req.user.uid).update({ termsVersion: PARTNER_TERMS_VERSION, termsAcceptedAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp() }); res.json({ version: PARTNER_TERMS_VERSION }); }
  catch (error) { console.error('Partner terms error:', error.message); sendInternalError(res, 'Unable to record terms acceptance'); }
});

app.get('/api/partners/terms', (req, res) => res.json({ version: PARTNER_TERMS_VERSION, status: 'DRAFT — pending legal approval', text: 'Partner terms are pending final legal approval.' }));

app.post('/api/partners/logo-signature', requireAuth, requireApprovedPartner, async (req, res) => {
  const mime = String(req.body.mimeType || '').toLowerCase();
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) return res.status(400).json({ error: 'Only PNG, JPEG or WebP logos are supported' });
  const timestamp = Math.floor(Date.now() / 1000); const publicId = `partner-logo-${req.user.uid}`; const folder = `${CLOUDINARY_FOLDER_NAMESPACE}/partners/${req.user.uid}`;
  const signature = cloudinary.utils.api_sign_request({ folder, public_id: publicId, timestamp }, process.env.CLOUDINARY_API_SECRET);
  res.json({ timestamp, folder, public_id: publicId, signature, cloud_name: process.env.CLOUDINARY_CLOUD_NAME, api_key: process.env.CLOUDINARY_API_KEY });
});

app.patch('/api/partners/logo', requireAuth, requireApprovedPartner, async (req, res) => {
  const logoUrl = normalizeText(req.body.logoUrl, 1000);
  const prefix = `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/`;
  if (logoUrl && !logoUrl.startsWith(prefix) || logoUrl && !logoUrl.includes(`/${CLOUDINARY_FOLDER_NAMESPACE}/partners/${req.user.uid}/`)) return res.status(400).json({ error: 'Logo must be stored in the FOTOJI partner namespace' });
  try { await db.collection('partners').doc(req.user.uid).update({ logoUrl: logoUrl || null, updatedAt: admin.firestore.FieldValue.serverTimestamp() }); res.json({ logoUrl: logoUrl || null }); }
  catch (error) { console.error('Partner logo update error:', error.message); sendInternalError(res, 'Unable to update partner logo'); }
});

app.get('/api/partners/events', requireAuth, requireApprovedPartner, async (req, res) => {
  try {
    const snapshot = await db.collection('events').where('resellerId', '==', req.user.uid).get();
    res.json({ events: snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })) });
  } catch (error) { console.error('Partner events error:', error.message); sendInternalError(res, 'Unable to load partner events'); }
});

app.get('/api/partners/events/:eventId/qr', requireAuth, requireApprovedPartner, async (req, res) => {
  const eventId = normalizeDocumentId(req.params.eventId);
  const token = normalizeInviteToken(req.query.token);
  try { const event = await db.collection('events').doc(eventId).get(); if (!event.exists || event.data().resellerId !== req.user.uid) return res.status(404).json({ error: 'Event not found' }); const invite = token ? await db.collection('guest_upload_invites').doc(hashInviteToken(token)).get() : null; if (!invite?.exists || invite.data().ownerId !== req.user.uid || invite.data().eventId !== eventId || !activeInviteData(invite)) return res.status(409).json({ error: 'Create or rotate an active guest invite first' }); const partner = await getPartner(req.user.uid); res.json({ eventId, guestPath: `/upload.html?invite=${encodeURIComponent(token)}`, branding: { businessName: partner.businessName, logoUrl: partner.logoUrl || null } }); }
  catch (error) { console.error('Partner QR error:', error.message); sendInternalError(res, 'Unable to load event QR'); }
});

app.post('/api/partners/events', requireAuth, requireApprovedPartner, async (req, res) => {
  const market = normalizeMarket(req.body.market) || req.partner.market;
  const name = normalizeText(req.body.name, 120, { required: true });
  const customerName = normalizeText(req.body.customerName, 120, { required: true });
  const customerEmail = normalizeEmail(req.body.customerEmail);
  const eventType = normalizeText(req.body.eventType, 80, { required: true });
  const eventDate = normalizeText(req.body.eventDate, 10);
  const entitlementId = normalizePaymentId(req.body.entitlementId);
  if (!name || !customerName || !customerEmail || !eventType || !eventDate || !market || !entitlementId || market !== req.partner.market) return res.status(400).json({ error: 'Valid customer, event, market and partner entitlement are required' });
  try {
    const eventRef = db.collection('events').doc(crypto.randomBytes(18).toString('base64url'));
    const entitlementRef = db.collection('partner_entitlements').doc(entitlementId);
    const now = new Date();
    let event;
    await db.runTransaction(async transaction => {
      const entitlement = await transaction.get(entitlementRef);
      if (!entitlement.exists || entitlement.data().partnerId !== req.user.uid || entitlement.data().market !== market || entitlement.data().status !== 'available') { const e = new Error('Partner entitlement unavailable'); e.statusCode = 409; throw e; }
      const planId = canonicalPlanId(entitlement.data().planId);
      if (!planId) { const e = new Error('Partner package unavailable'); e.statusCode = 409; throw e; }
      const expiresAt = new Date(now.getTime() + PLAN_CATALOGUE[planId].activeDays * 86400000);
      event = { ownerId: req.user.uid, resellerId: req.user.uid, customerName, customerEmail, eventType, eventDate, name, status: 'active', market, environment: APP_ENV, planId, photoQuota: PLAN_CATALOGUE[planId].photoQuota, uploadCount: 0, pendingUploadCount: 0, entitlementId, createdAt: admin.firestore.Timestamp.fromDate(now), updatedAt: admin.firestore.Timestamp.fromDate(now), expiresAt: admin.firestore.Timestamp.fromDate(expiresAt) };
      transaction.create(eventRef, event); transaction.update(entitlementRef, { status: 'consumed', eventId: eventRef.id, consumedAt: admin.firestore.FieldValue.serverTimestamp() });
    });
    res.status(201).json({ event: { id: eventRef.id, ...event } });
  } catch (error) { console.error('Partner event creation error:', error.message); res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Unable to create partner event' }); }
});

app.post('/api/partners/events/:eventId/handover', requireAuth, requireApprovedPartner, async (req, res) => {
  const eventId = normalizeDocumentId(req.params.eventId);
  if (!eventId) return res.status(400).json({ error: 'Valid event ID required' });
  try {
    const ref = db.collection('events').doc(eventId); const snapshot = await ref.get();
    if (!snapshot.exists || snapshot.data().resellerId !== req.user.uid || snapshot.data().ownerId !== req.user.uid) return res.status(404).json({ error: 'Event not found' });
    const rawToken = crypto.randomBytes(32).toString('base64url');
    await db.collection('event_handover_invites').doc(hashInviteToken(rawToken)).set({ eventId, resellerId: req.user.uid, customerEmail: normalizeEmail(snapshot.data().customerEmail), expiresAt: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 7 * 86400000)), usedAt: null, createdAt: admin.firestore.FieldValue.serverTimestamp() });
    res.json({ expiresInDays: 7, claimToken: rawToken });
  } catch (error) { console.error('Handover creation error:', error.message); sendInternalError(res, 'Unable to create handover invitation'); }
});

app.post('/api/partners/events/:eventId/handover/resend', requireAuth, requireApprovedPartner, partnerInviteLimiter, async (req, res) => {
  const eventId = normalizeDocumentId(req.params.eventId);
  try {
    const event = await db.collection('events').doc(eventId).get();
    if (!event.exists || event.data().resellerId !== req.user.uid || event.data().ownerId !== req.user.uid) return res.status(404).json({ error: 'Event not found' });
    const token = crypto.randomBytes(32).toString('base64url');
    const invite = { eventId, resellerId: req.user.uid, customerEmail: normalizeEmail(event.data().customerEmail), expiresAt: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 7 * 86400000)), usedAt: null, createdAt: admin.firestore.FieldValue.serverTimestamp() };
    await db.collection('event_handover_invites').doc(hashInviteToken(token)).set(invite);
    const link = `${FRONTEND_PUBLIC_URL}/claim-event.html?token=${encodeURIComponent(token)}`;
    let delivered = false;
    if (SMTP_FROM && CONTACT_RECIPIENT) { await sendEmail(invite.customerEmail, 'Claim your Fotoji event', `<p>Your event is ready to claim.</p><p><a href="${escapeHtml(link)}">Claim event</a></p>`); delivered = true; }
    res.json({ delivered, expiresInDays: 7, manualLink: delivered ? undefined : link });
  } catch (error) { console.error('Handover resend error:', error.message); sendInternalError(res, 'Unable to resend invitation'); }
});

app.post('/api/partners/events/:eventId/access', requireAuth, async (req, res) => {
  const eventId = normalizeDocumentId(req.params.eventId); const grant = req.body.grant === true;
  try {
    const eventRef = db.collection('events').doc(eventId); const event = await eventRef.get();
    if (!event.exists || event.data().ownerId !== req.user.uid || !event.data().resellerId) return res.status(403).json({ error: 'Event owner access required' });
    await eventRef.update({ resellerGalleryAccess: grant, resellerGalleryAccessUpdatedAt: admin.firestore.FieldValue.serverTimestamp(), resellerGalleryAccessUpdatedBy: req.user.uid });
    await db.collection('event_audit').add({ eventId, action: grant ? 'reseller_access_granted' : 'reseller_access_revoked', actorId: req.user.uid, createdAt: admin.firestore.FieldValue.serverTimestamp() });
    res.json({ resellerGalleryAccess: grant });
  } catch (error) { console.error('Partner access update error:', error.message); sendInternalError(res, 'Unable to update partner access'); }
});
app.get('/api/partners/events/:eventId/access', requireAuth, async (req, res) => {
  try {
    const event = await db.collection('events').doc(normalizeDocumentId(req.params.eventId)).get();
    if (!event.exists || event.data().ownerId !== req.user.uid || !event.data().resellerId) return res.status(404).json({ error: 'Reseller access is not applicable' });
    res.json({ eventId: event.id, resellerId: event.data().resellerId, accessGranted: event.data().resellerAccessGranted === true });
  } catch (error) { console.error('Partner access status error:', error.message); sendInternalError(res, 'Unable to load reseller access'); }
});

app.get('/api/partners/pricing', requireAuth, requireApprovedPartner, async (req, res) => {
  try { const snapshot = await db.collection(WHOLESALE_COLLECTION).where('market', '==', req.partner.market).where('enabled', '==', true).get(); res.json({ market: req.partner.market, packages: snapshot.docs.map(doc => ({ id: doc.id, ...doc.data(), calculatedPriceCents: calculateWholesalePrice(doc.data()) })) }); }
  catch (error) { console.error('Partner pricing error:', error.message); sendInternalError(res, 'Unable to load partner pricing'); }
});

app.post('/api/partners/checkout', requireAuth, requireApprovedPartner, checkoutLimiter, async (req, res) => {
  const planId = canonicalPlanId(req.body.plan); const market = req.partner.market; const offer = planId ? await db.collection(WHOLESALE_COLLECTION).doc(`${market}_${planId}`).get() : null;
  if (!offer?.exists || offer.data().enabled !== true) return res.status(503).json({ error: 'Wholesale package is not approved' });
  const amount = calculateWholesalePrice(offer.data(), new Date(), 1); if (!Number.isInteger(amount) || amount < 1) return res.status(503).json({ error: 'Wholesale price is unavailable' });
  if (market === 'in') {
    if (!(await paymentChannelReady('in', 'reseller'))) return res.status(503).json({ error: 'India partner checkout is not yet enabled' });
    if (!razorpayReady()) return res.status(503).json({ error: 'India checkout is not configured' });
    try { const response = await fetch('https://api.razorpay.com/v1/orders', { method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64')}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ amount, currency: 'INR', receipt: crypto.randomBytes(16).toString('hex'), notes: { partnerId: req.user.uid, planId } }) }); const order = await response.json(); if (!response.ok || !order.id) return res.status(502).json({ error: 'Unable to create wholesale order' }); await db.collection('partner_checkouts').doc(order.id).create({ id: order.id, partnerId: req.user.uid, market, planId, amountMinor: amount, status: 'pending', createdAt: admin.firestore.FieldValue.serverTimestamp() }); return res.status(201).json({ provider: 'razorpay', orderId: order.id, amount, currency: 'INR', keyId: process.env.RAZORPAY_KEY_ID }); } catch (error) { console.error('Partner checkout error:', error.message); return sendInternalError(res, 'Unable to create wholesale order'); }
  }
  const merchantId = process.env.PAYFAST_MERCHANT_ID;
  const merchantKey = process.env.PAYFAST_MERCHANT_KEY;
  if (!(await paymentChannelReady('za', 'reseller')) || !merchantId || !merchantKey || !BACKEND_PUBLIC_URL || !FRONTEND_PUBLIC_URL) return res.status(503).json({ error: 'South African wholesale checkout is not yet enabled' });
  const checkoutId = `partner_${crypto.randomBytes(18).toString('base64url')}`;
  const capability = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
  await db.collection('partner_checkouts').doc(checkoutId).create({ id: checkoutId, partnerId: req.user.uid, market, planId, amountMinor: amount, status: 'pending', merchantId, capabilityHash: crypto.createHash('sha256').update(capability).digest('hex'), expiresAt: admin.firestore.Timestamp.fromDate(expiresAt), createdAt: admin.firestore.FieldValue.serverTimestamp() });
  const fields = { merchant_id: merchantId, merchant_key: merchantKey, return_url: `${publicUrlForMarket('za')}/partner-dashboard.html?checkout=${checkoutId}`, cancel_url: `${publicUrlForMarket('za')}/partner-dashboard.html?checkout=${checkoutId}&cancelled=1`, notify_url: `${BACKEND_PUBLIC_URL}/api/payfast-notify`, m_payment_id: checkoutId, amount: (amount / 100).toFixed(2), item_name: `Fotoji partner ${planId} plan`, email_address: req.user.email };
  fields.signature = payFastSignature(fields);
  return res.status(201).json({ provider: 'payfast', checkoutId, capability, processUrl: process.env.PAYFAST_PROCESS_URL || 'https://www.payfast.co.za/eng/process', fields, expiresAt: expiresAt.toISOString() });
});

app.post('/api/partners/checkout/verify', requireAuth, requireApprovedPartner, async (req, res) => {
  const orderId = normalizePaymentId(req.body.orderId); const paymentId = normalizePaymentId(req.body.paymentId); const signature = String(req.body.signature || '');
  if (!orderId || !paymentId || !timingSafeTextEqual(signature, razorpaySignature(orderId, paymentId))) return res.status(400).json({ error: 'Invalid payment verification' });
  const ref = db.collection('partner_checkouts').doc(orderId); const snap = await ref.get(); if (!snap.exists || snap.data().partnerId !== req.user.uid || snap.data().status !== 'pending') return res.status(409).json({ error: 'Wholesale order unavailable' });
  const entitlementRef = db.collection('partner_entitlements').doc(`rzp_${orderId}`); const paymentRef = db.collection('payments').doc(`partner_${orderId}`);
  await db.runTransaction(async transaction => { const fresh = await transaction.get(ref); if (fresh.data().status !== 'pending') return; transaction.create(entitlementRef, { partnerId: req.user.uid, market: snap.data().market, planId: snap.data().planId, status: 'available', paymentReference: orderId, createdAt: admin.firestore.FieldValue.serverTimestamp() }); transaction.create(paymentRef, { checkoutId: orderId, partnerId: req.user.uid, market: snap.data().market, planId: snap.data().planId, provider: 'razorpay', amountMinor: snap.data().amountMinor, currency: 'INR', status: 'success', paymentId, createdAt: admin.firestore.FieldValue.serverTimestamp() }); transaction.update(ref, { status: 'completed', paymentId, entitlementId: entitlementRef.id, completedAt: admin.firestore.FieldValue.serverTimestamp() }); });
  res.json({ status: 'completed', entitlementId: entitlementRef.id });
});

app.post('/api/events/claim', requireAuth, async (req, res) => {
  const token = String(req.body.token || '');
  if (!INVITE_TOKEN_PATTERN.test(token)) return res.status(400).json({ error: 'Valid claim token required' });
  try {
    const ref = db.collection('event_handover_invites').doc(hashInviteToken(token)); const invite = await ref.get();
    if (!invite.exists || invite.data().usedAt || (toDate(invite.data().expiresAt) || new Date(0)) <= new Date()) return res.status(409).json({ error: 'Claim invitation is invalid or expired' });
    if (normalizeEmail(req.user.email) !== normalizeEmail(invite.data().customerEmail)) return res.status(403).json({ error: 'Claim invitation belongs to another account' });
    const eventRef = db.collection('events').doc(invite.data().eventId); const event = await eventRef.get();
    if (!event.exists || event.data().ownerId !== invite.data().resellerId) return res.status(409).json({ error: 'Event is no longer claimable' });
    await db.runTransaction(async transaction => { transaction.update(eventRef, { ownerId: req.user.uid, customerClaimedAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp() }); transaction.update(ref, { usedAt: admin.firestore.FieldValue.serverTimestamp(), claimedBy: req.user.uid }); });
    res.json({ eventId: event.id });
  } catch (error) { console.error('Event claim error:', error.message); sendInternalError(res, 'Unable to claim event'); }
});

app.get('/api/admin/partners', async (req, res) => {
  try {
    const snapshot = await db.collection('partners').get();
    res.json({ partners: snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })) });
  } catch (error) { console.error('Admin partner list error:', error.message); sendInternalError(res, 'Unable to load partner applications'); }
});

app.patch('/api/admin/partners/:partnerId', async (req, res) => {
  const status = ['pending', 'approved', 'suspended', 'rejected'].includes(req.body.status) ? req.body.status : null;
  if (!status) return res.status(400).json({ error: 'Invalid partner status' });
  try { await db.collection('partners').doc(normalizeDocumentId(req.params.partnerId)).update({ status, reviewedBy: req.user.uid, reviewedAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp() }); res.json({ status }); }
  catch (error) { console.error('Admin partner update error:', error.message); sendInternalError(res, 'Unable to update partner status'); }
});

app.post('/api/admin/partner-pricing', async (req, res) => {
  const market = normalizeMarket(req.body.market); const planId = canonicalPlanId(req.body.planId); const retailPriceCents = Number(req.body.retailPriceCents);
  if (!market || !planId || !Number.isInteger(retailPriceCents) || retailPriceCents < 0) return res.status(400).json({ error: 'Valid market, package and non-negative integer price required' });
  const volumeTiers = Array.isArray(req.body.volumeTiers) ? req.body.volumeTiers.filter(t => Number.isInteger(t.minimum) && t.minimum > 0 && Number.isInteger(t.priceCents) && t.priceCents >= 0).sort((a, b) => a.minimum - b.minimum) : [];
  if (volumeTiers.some((tier, index) => index && tier.priceCents > volumeTiers[index - 1].priceCents)) return res.status(400).json({ error: 'Volume prices must not increase by tier' });
  try { const ref = db.collection(WHOLESALE_COLLECTION).doc(`${market}_${planId}`); await ref.set({ market, planId, retailPriceCents, volumeTiers, overrides: req.body.overrides && typeof req.body.overrides === 'object' ? req.body.overrides : {}, enabled: req.body.enabled === true, effectiveFrom: req.body.effectiveFrom ? admin.firestore.Timestamp.fromDate(new Date(req.body.effectiveFrom)) : admin.firestore.FieldValue.serverTimestamp(), updatedBy: req.user.uid, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true }); res.json({ id: ref.id, enabled: req.body.enabled === true }); }
  catch (error) { console.error('Partner pricing update error:', error.message); sendInternalError(res, 'Unable to save partner pricing'); }
});

app.get('/api/admin/catalogue', async (req, res) => {
  const market = normalizeMarket(req.query.market) || 'za';
  const plans = await Promise.all(Object.keys(PLAN_CATALOGUE).map(id => getCommercialPlan(market, id)));
  res.json({ market, plans });
});
app.get('/api/admin/payment-activation', async (req, res) => { const rows = []; for (const market of ['za', 'in']) for (const channel of ['retail', 'reseller']) { const doc = await db.collection('payment_activation').doc(`${market}_${channel}`).get(); rows.push({ market, channel, enabled: doc.exists && doc.data().enabled === true }); } res.json({ channels: rows }); });
app.patch('/api/admin/payment-activation/:market/:channel', async (req, res) => { const market = normalizeMarket(req.params.market); const channel = ['retail', 'reseller'].includes(req.params.channel) ? req.params.channel : null; if (!market || !channel || typeof req.body.enabled !== 'boolean') return res.status(400).json({ error: 'Invalid payment activation' }); await db.collection('payment_activation').doc(`${market}_${channel}`).set({ market, channel, enabled: req.body.enabled, updatedBy: req.user.uid, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true }); res.json({ market, channel, enabled: req.body.enabled }); });

app.patch('/api/admin/catalogue/:market/:planId', async (req, res) => {
  const market = normalizeMarket(req.params.market); const planId = canonicalPlanId(req.params.planId);
  const priceMinor = Number(req.body.priceMinor); const photoQuota = Number(req.body.photoQuota); const videoQuota = Number(req.body.videoQuota); const maxPhotoSizeBytes = Number(req.body.maxPhotoSizeBytes); const maxVideoSizeBytes = Number(req.body.maxVideoSizeBytes); const retentionDays = Number(req.body.retentionDays); const acceptancePriceMinor = req.body.acceptancePriceMinor === '' || req.body.acceptancePriceMinor === undefined ? null : Number(req.body.acceptancePriceMinor); const promotionalPriceMinor = req.body.promotionalPriceMinor === '' || req.body.promotionalPriceMinor === undefined ? null : Number(req.body.promotionalPriceMinor);
  if (!market || !planId || !Number.isSafeInteger(priceMinor) || priceMinor < 0 || (acceptancePriceMinor !== null && (!Number.isSafeInteger(acceptancePriceMinor) || acceptancePriceMinor < 1)) || !Number.isSafeInteger(photoQuota) || photoQuota < 0 || !Number.isSafeInteger(videoQuota) || videoQuota < 0 || !Number.isSafeInteger(maxPhotoSizeBytes) || maxPhotoSizeBytes < 1 || !Number.isSafeInteger(maxVideoSizeBytes) || maxVideoSizeBytes < 1 || !Number.isSafeInteger(retentionDays) || retentionDays < 1) return res.status(400).json({ error: 'Invalid catalogue settings' });
  try {
    const ref = db.collection('commercial_catalogue').doc(`${market}_${planId}`); const auditRef = db.collection('commercial_catalogue_audit').doc(); let beforeData = null;
    await db.runTransaction(async transaction => { const before = await transaction.get(ref); beforeData = before.exists ? before.data() : null; const current = beforeData || INITIAL_MARKET_CATALOGUE[market][planId]; const after = { ...current, market, planId, name: normalizeText(req.body.name, 120) || INITIAL_MARKET_CATALOGUE[market][planId].name, description: normalizeText(req.body.description, 500) || current.description || '', currency: market === 'in' ? 'INR' : 'ZAR', priceMinor, acceptancePriceMinor, photoQuota, videoQuota, maxPhotoSizeBytes, maxVideoSizeBytes, retentionDays, zipEnabled: req.body.zipEnabled === undefined ? current.zipEnabled !== false : req.body.zipEnabled === true, registryEnabled: req.body.registryEnabled === undefined ? current.registryEnabled !== false : req.body.registryEnabled === true, enabled: req.body.enabled === true, promotionalPriceMinor, promotionStartAt: req.body.promotionStartAt || null, promotionEndAt: req.body.promotionEndAt || null, updatedBy: req.user.uid, updatedAt: admin.firestore.FieldValue.serverTimestamp() }; transaction.set(ref, after, { merge: true }); transaction.create(auditRef, { market, planId, actorId: req.user.uid, before: beforeData, after: { priceMinor, promotionalPriceMinor, promotionStartAt: after.promotionStartAt, promotionEndAt: after.promotionEndAt, photoQuota, videoQuota, maxPhotoSizeBytes, maxVideoSizeBytes, retentionDays }, createdAt: admin.firestore.FieldValue.serverTimestamp() }); });
    res.json({ market, planId, success: true });
  } catch (error) { console.error('Catalogue update error:', error.message); sendInternalError(res, 'Unable to update catalogue'); }
});

// ==================== ADMIN: GET ALL USERS ====================
app.get('/api/admin/users', async (req, res) => {
  try {
    const snap = await db.collection('users').orderBy('createdAt', 'desc').get();
    const users = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json({ users });
  } catch (error) {
    console.error('❌ Admin users error:', error);
    sendInternalError(res, 'Unable to load users');
  }
});

// ==================== ADMIN: GET ALL EVENTS ====================
app.get('/api/admin/events', async (req, res) => {
  try {
    const snap = await db.collection('events').orderBy('createdAt', 'desc').get();
    const events = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json({ events });
  } catch (error) {
    console.error('❌ Admin events error:', error);
    sendInternalError(res, 'Unable to load events');
  }
});

// ==================== ADMIN: GET ALL UPLOADS ====================
app.get('/api/admin/uploads', async (req, res) => {
  try {
    const snap = await db.collection('uploads').orderBy('timestamp', 'desc').get();
    const uploads = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json({ uploads });
  } catch (error) {
    console.error('❌ Admin uploads error:', error);
    sendInternalError(res, 'Unable to load uploads');
  }
});

// ==================== ADMIN: GET ALL PAYMENTS ====================
app.get('/api/admin/payments', async (req, res) => {
  try {
    const snap = await db.collection('payments').orderBy('createdAt', 'desc').get();
    const payments = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json({ payments });
  } catch (error) {
    console.error('❌ Admin payments error:', error);
    sendInternalError(res, 'Unable to load payments');
  }
});

// ==================== EMAIL TRANSPORTER ====================
function emailConfigured(environment = process.env) {
  return ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM']
    .every(name => Boolean(String(environment[name] || '').trim()));
}
const transporter = emailConfigured() ? nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: parseInt(process.env.SMTP_PORT || '587'),
  secure: false,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
}) : null;

async function sendEmail(to, subject, html) {
  if (!transporter) {
    console.warn('⚠️ Email delivery is not configured');
    return false;
  }
  try {
    await transporter.sendMail({
      from: SMTP_FROM,
      to,
      subject,
      html
    });
    console.log(`✅ Email sent to ${to}: ${subject}`);
    return true;
  } catch (err) {
    console.error(`❌ Email failed to ${to}:`, err.message);
    return false;
  }
}

// ==================== CONTACT FORM ====================
app.post('/api/contact', contactLimiter, async (req, res) => {
  if (!emailConfigured() || !String(process.env.CONTACT_RECIPIENT || '').trim()) {
    return res.status(503).json({ error: 'Email service is not configured' });
  }
  const name = normalizeText(req.body.name, 100, { required: true });
  const surname = normalizeText(req.body.surname, 100);
  const email = normalizeEmail(req.body.email);
  const message = normalizeText(req.body.message, 5000, { required: true, multiline: true });

  if (!name || surname === null || !email || !message) {
    return res.status(400).json({ error: 'Invalid contact-form details' });
  }

  try {
    const safeName = escapeHtml(name);
    const safeSurname = escapeHtml(surname);
    const safeEmail = escapeHtml(email);
    const safeMessage = escapeHtml(message).replace(/\r?\n/g, '<br>');

    // Email to site owner
    await sendEmail(
      CONTACT_RECIPIENT,
      `New contact message from ${name} ${surname || ''}`,
      `
      <div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:2rem;">
        <img src="${FRONTEND_PUBLIC_URL}/images/fotoji-logo.jpg" alt="Fotoji" style="height:48px;border-radius:12px;margin-bottom:1.5rem;" />
        <h2 style="color:#2563eb;">New Contact Message</h2>
        <p><strong>Name:</strong> ${safeName} ${safeSurname}</p>
        <p><strong>Email:</strong> <a href="mailto:${safeEmail}">${safeEmail}</a></p>
        <p><strong>Message:</strong></p>
        <p style="background:#f9fafb;padding:1rem;border-radius:8px;color:#374151;border-left:4px solid #7c3aed;">${safeMessage}</p>
        <p style="color:#9ca3af;font-size:0.85rem;margin-top:2rem;">Fotoji</p>
      </div>
      `
    );

    // Auto-reply to the sender
    await sendEmail(
      email,
      "We've received your message — Fotoji",
      `
      <div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:2rem;">
        <img src="${FRONTEND_PUBLIC_URL}/images/fotoji-logo.jpg" alt="Fotoji" style="height:48px;border-radius:12px;margin-bottom:1.5rem;" />
        <h2 style="color:#2563eb;">We got your message!</h2>
        <p style="color:#4b5563;">Hi ${safeName},</p>
        <p style="color:#4b5563;">Thanks for getting in touch with Fotoji. We've received your message and will get back to you as soon as possible.</p>
        <p style="color:#4b5563;">In the meantime, feel free to explore our <a href="${FRONTEND_PUBLIC_URL}/pricing.html" style="color:#7c3aed;">pricing plans</a>.</p>
        <p style="color:#9ca3af;font-size:0.85rem;margin-top:2rem;">Fotoji</p>
      </div>
      `
    );

    console.log(`✅ Contact form submitted by ${name} (${email})`);
    res.json({ success: true });

  } catch (error) {
    console.error('❌ Contact form error:', error);
    res.status(500).json({ error: 'Failed to send message' });
  }
});

// ==================== SEND REMINDER EMAILS (3 days before expiry) ====================
// Called daily by cron — sends reminders for explicit events expiring in 3 days.
app.get('/api/cron/send-reminders', requireCron, async (req, res) => {
  if (!emailConfigured()) {
    return res.status(503).json({ error: 'Email service is not configured' });
  }
  try {
    const now = new Date();
    const in3Days = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
    const in4Days = new Date(now.getTime() + 4 * 24 * 60 * 60 * 1000);

    const snap = await db.collection('events')
      .where('expiresAt', '>=', admin.firestore.Timestamp.fromDate(in3Days))
      .where('expiresAt', '<=', admin.firestore.Timestamp.fromDate(in4Days))
      .get();

    let sent = 0;
    for (const doc of snap.docs) {
      const event = doc.data();
      if (!event.ownerId || !event.expiresAt || event.status === 'archived') continue;
      const userDoc = await db.collection('users').doc(event.ownerId).get();
      const user = userDoc.exists ? userDoc.data() : {};
      if (!user.email) continue;

      const expiry = toDate(event.expiresAt).toLocaleDateString('en-ZA');
      await sendEmail(
        user.email,
        'Your Fotoji gallery expires in 3 days — download your photos!',
        `
        <div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:2rem;">
          <img src="${FRONTEND_PUBLIC_URL}/images/fotoji-logo.jpg" alt="Fotoji" style="height:48px;border-radius:12px;margin-bottom:1.5rem;" />
          <h2 style="color:#2563eb;">Your gallery expires on ${expiry}</h2>
          <p style="color:#4b5563;">Hi there,</p>
          <p style="color:#4b5563;">Your <strong>Fotoji</strong> gallery for <strong>${escapeHtml(event.name || 'your event')}</strong> will expire in <strong>3 days</strong> on <strong>${expiry}</strong>.</p>
          <p style="color:#4b5563;">Please log in and download your photos as a ZIP before they are removed.</p>
          <a href="${FRONTEND_PUBLIC_URL}/dashboard.html?event=${encodeURIComponent(doc.id)}"
             style="display:inline-block;background:#7c3aed;color:white;padding:0.9rem 2rem;border-radius:10px;text-decoration:none;font-weight:700;margin:1.5rem 0;">
            Download My Photos
          </a>
          <p style="color:#9ca3af;font-size:0.85rem;margin-top:2rem;">Fotoji</p>
        </div>
        `
      );
      sent++;
    }

    console.log(`✅ Reminders sent: ${sent}`);
    res.json({ success: true, remindersSent: sent });

  } catch (error) {
    console.error('❌ Send reminders error:', error);
    sendInternalError(res, 'Unable to send reminders');
  }
});

// ==================== PROCESS EXPIRED GALLERIES ====================
// Called daily by cron — archives media for expired explicit events.
app.get('/api/cron/process-expired', requireCron, async (req, res) => {
  try {
    const now = new Date();

    const eventsSnap = await db.collection('events')
      .where('expiresAt', '<=', admin.firestore.Timestamp.fromDate(now))
      .get();

    let processed = 0;
    let archived = 0;
    let errors = 0;

    for (const eventDoc of eventsSnap.docs) {
      const event = eventDoc.data();
      const eventId = eventDoc.id;
      const userId = event.ownerId;

      if (!userId || event.planId === 'free' || event.status === 'archived' || event.archivedAt) continue;

      try {
        const uploadsSnap = await db.collection('uploads')
          .where('eventId', '==', eventId)
          .get();

        for (const uploadDoc of uploadsSnap.docs) {
          const upload = uploadDoc.data();
          if (!upload.publicId) continue;

          try {
            // Move image to archive folder in Cloudinary
            const archiveFolder = mediaFolder(userId, eventId, { archived: true });
            const newPublicId = `${archiveFolder}/${upload.publicId.split('/').pop()}`;

            await cloudinary.uploader.rename(upload.publicId, newPublicId, {
              overwrite: true,
              invalidate: true
            });

            // Update Firestore record with new archived URL
            const newUrl = String(upload.url || '').replace(mediaFolder(userId, eventId), archiveFolder);
            await uploadDoc.ref.update({
              publicId: newPublicId,
              url: newUrl,
              archived: true,
              archivedAt: admin.firestore.FieldValue.serverTimestamp()
            });

            archived++;
          } catch (imgErr) {
            console.error(`❌ Failed to archive image ${upload.publicId}:`, imgErr.message);
            errors++;
          }
        }

        await eventDoc.ref.update({
          status: 'archived',
          archivedAt: admin.firestore.FieldValue.serverTimestamp()
        });

        const userDoc = await db.collection('users').doc(userId).get();
        const user = userDoc.exists ? userDoc.data() : {};
        if (user.email) {
          await sendEmail(
            user.email,
            'Your Fotoji gallery has expired',
            `
            <div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:2rem;">
              <img src="${FRONTEND_PUBLIC_URL}/images/fotoji-logo.jpg" alt="Fotoji" style="height:48px;border-radius:12px;margin-bottom:1.5rem;" />
              <h2 style="color:#2563eb;">Your gallery has expired</h2>
              <p style="color:#4b5563;">Hi there,</p>
              <p style="color:#4b5563;">Your <strong>Fotoji</strong> gallery for <strong>${escapeHtml(event.name || 'your event')}</strong> has now expired and your photos have been archived.</p>
              <p style="color:#4b5563;">If you still need access to your photos, please contact us and we can assist.</p>
              <p style="color:#4b5563;">Want to start a new event? You can register again at any time.</p>
              <a href="${FRONTEND_PUBLIC_URL}/pricing.html"
                 style="display:inline-block;background:#7c3aed;color:white;padding:0.9rem 2rem;border-radius:10px;text-decoration:none;font-weight:700;margin:1.5rem 0;">
                Start a New Event
              </a>
              <p style="color:#9ca3af;font-size:0.85rem;margin-top:2rem;">Fotoji</p>
            </div>
            `
          );
        }

        processed++;
      } catch (userErr) {
        console.error(`❌ Failed to process event ${eventId}:`, userErr.message);
        errors++;
      }
    }

    console.log(`✅ Expired galleries processed: ${processed}, images archived: ${archived}, errors: ${errors}`);
    res.json({ success: true, processed, archived, errors });

  } catch (error) {
    console.error('❌ Process expired error:', error);
    sendInternalError(res, 'Unable to process expired galleries');
  }
});

app.get('/api/cron/process-registry-reservations', requireCron, async (req, res) => {
  try { const snapshot = await db.collection('gift_reservations').where('status', '==', 'reserved').get(); let expired = 0; for (const doc of snapshot.docs) { const data = doc.data(); if ((toDate(data.expiresAt) || new Date(0)) > new Date()) continue; const itemRef = db.collection('gift_registries').doc(data.eventId).collection('items').doc(data.itemId); await db.runTransaction(async transaction => { const current = await transaction.get(doc.ref); if (!current.exists || current.data().status !== 'reserved' || (toDate(current.data().expiresAt) || new Date(0)) > new Date()) return; transaction.update(current.ref, { status: 'expired', expiredAt: admin.firestore.FieldValue.serverTimestamp() }); transaction.update(itemRef, { reservedQuantity: admin.firestore.FieldValue.increment(-(Number(data.quantity) || 0)), updatedAt: admin.firestore.FieldValue.serverTimestamp() }); }); expired++; } res.json({ processed: expired }); } catch (error) { console.error('Registry reservation cleanup error:', error.message); sendInternalError(res, 'Unable to process reservations'); }
});

// ==================== ADMIN: VIEW ARCHIVED IMAGES ====================
// Admin-only endpoint to browse archived images
app.get('/api/admin/archived', async (req, res) => {
  try {
    const snap = await db.collection('uploads')
      .where('archived', '==', true)
      .get();

    const archived = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json({ archived, total: archived.length });
  } catch (error) {
    console.error('❌ Admin archived uploads error:', error);
    sendInternalError(res, 'Unable to load archived uploads');
  }
});

// ==================== ADMIN: MAKE USER ADMIN ====================
app.post('/api/admin/make-admin', async (req, res) => {
  try {
    const userId = normalizeDocumentId(req.body.userId);
    if (!userId) return res.status(400).json({ error: 'Invalid user ID' });

    const userRef = db.collection('users').doc(userId);
    const userDoc = await userRef.get();
    if (!userDoc.exists) return res.status(404).json({ error: 'User not found' });

    await userRef.update({ isAdmin: true });
    console.log(`✅ User ${userId} promoted to admin`);
    res.json({ success: true });

  } catch (error) {
    console.error('❌ Make admin error:', error);
    sendInternalError(res, 'Unable to grant administrator access');
  }
});

// ==================== ADMIN: CREATE EVENT ====================
app.post('/api/admin/create-event', async (req, res) => {
  const email = normalizeEmail(req.body.email);
  const password = normalizePassword(req.body.password);
  const requestedPlan = normalizePlan(req.body.plan, ADMIN_PLANS);
  const plan = requestedPlan === 'unlimited' ? 'unlimited' : canonicalPlanId(requestedPlan);
  const eventName = normalizeText(req.body.eventName, 120);

  if (!email || !password || !plan || eventName === null) {
    return res.status(400).json({ error: 'Invalid event-account details' });
  }

  try {
    let userId;
    let newAccount = false;
    try {
      const existingUser = await admin.auth().getUserByEmail(email);
      userId = existingUser.uid;
    } catch {
      const newUser = await admin.auth().createUser({ email, password, emailVerified: false });
      userId = newUser.uid;
      newAccount = true;
    }

    const planDays = getPlanDays(plan);
    const expiresAt = planDays > 0
      ? new Date(Date.now() + planDays * 24 * 60 * 60 * 1000)
      : null;
    const eventId = crypto.randomBytes(18).toString('base64url');
    const now = new Date();

    await db.collection('users').doc(userId).set({
      email,
      defaultEventId: eventId,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      ...(newAccount ? { createdAt: admin.firestore.FieldValue.serverTimestamp(), isAdmin: false } : {})
    }, { merge: true });
    await db.collection('events').doc(eventId).create({
      ownerId: userId,
      name: eventName || 'My Event',
      status: 'active',
      market: requestMarket(req),
      environment: APP_ENV,
      planId: plan,
      photoQuota: plan === 'unlimited' ? 'unlimited' : getPhotoLimit(plan),
      uploadCount: 0,
      pendingUploadCount: 0,
      createdAt: admin.firestore.Timestamp.fromDate(now),
      updatedAt: admin.firestore.Timestamp.fromDate(now),
      expiresAt: expiresAt ? admin.firestore.Timestamp.fromDate(expiresAt) : null,
      lifecycleMetadata: { adminProvisioned: true }
    });

    console.log(`✅ Admin created event — ${email} (plan: ${plan})`);
    res.json({ success: true, userId, eventId });

  } catch (error) {
    console.error('❌ Admin create event error:', error);
    sendInternalError(res, 'Unable to create event account');
  }
});

// ==================== ADMIN: REMOVE ADMIN STATUS ====================
app.post('/api/admin/remove-admin', async (req, res) => {
  try {
    const userId = normalizeDocumentId(req.body.userId);
    if (!userId) return res.status(400).json({ error: 'Invalid user ID' });

    const userRef = db.collection('users').doc(userId);
    const userDoc = await userRef.get();
    if (!userDoc.exists) return res.status(404).json({ error: 'User not found' });

    await userRef.update({ isAdmin: false });
    console.log(`✅ Admin status removed for user ${userId}`);
    res.json({ success: true });
  } catch (error) {
    console.error('❌ Remove admin error:', error);
    sendInternalError(res, 'Unable to remove administrator access');
  }
});

// ==================== ADMIN: DELETE USER (COMPLETE) ====================
app.post('/api/admin/delete-user', async (req, res) => {
  const userId = normalizeDocumentId(req.body.userId);
  if (!userId) return res.status(400).json({ error: 'Invalid user ID' });
  return res.status(409).json({
    error: 'Account deletion is disabled until the multi-event cleanup workflow is available',
    code: 'ACCOUNT_DELETION_DISABLED'
  });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);

  if (error.message === 'Origin not allowed by CORS') {
    console.warn('⚠️ Blocked request from a disallowed CORS origin');
    return res.status(403).json({ error: 'Origin not allowed' });
  }

  console.error('❌ Unhandled request error:', error);

  if (error.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid request body' });
  }

  return sendInternalError(res);
});

// ==================== START SERVER ====================
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`🚀 Fotoji backend running on port ${PORT}`);
  });
} else {
  module.exports = app;
}
