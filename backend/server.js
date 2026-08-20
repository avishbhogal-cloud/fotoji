require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const admin = require('firebase-admin');
const crypto = require('crypto');
const cloudinary = require('cloudinary').v2;
const nodemailer = require('nodemailer');

// ==================== FIREBASE INIT ====================
let serviceAccount;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
} else {
  serviceAccount = require('./serviceAccountKey.json');
}

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  projectId: 'events-in-2ff62'
});

const db = admin.firestore();
const app = express();

// ==================== CLOUDINARY INIT ====================
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const defaultAllowedOrigins = [
  'https://events-in-2ff62.web.app',
  'https://events-in-2ff62.firebaseapp.com',
  'http://localhost:5000',
  'http://127.0.0.1:5000'
];
const configuredAllowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean);
const allowedOrigins = new Set([...defaultAllowedOrigins, ...configuredAllowedOrigins]);

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true);
    return callback(new Error('Origin not allowed by CORS'));
  },
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Cron-Secret'],
  maxAge: 86400
}));
app.use(express.json({ limit: '100kb' }));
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

// ==================== HELPERS ====================
function getPhotoLimit(plan) {
  const limits = {
    free: 5,
    personal: 100, '50': 100,
    event: 200,    '150': 200,
    pro: 500,      '500': 500
  };
  return limits[plan];
}

const PUBLIC_PLANS = new Set(['free']);
const PAID_PLANS = new Set(['personal', '50', 'event', '150', 'pro', '500']);
const ADMIN_PLANS = new Set([...PUBLIC_PLANS, ...PAID_PLANS, 'unlimited']);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOCUMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PAYMENT_ID_PATTERN = /^[A-Za-z0-9@._+-]{1,200}$/;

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
  const days = {
    free: 0,
    personal: 30, '50': 30,
    event: 30,    '150': 30,
    pro: 30,      '500': 30
  };
  return days[plan] || 0;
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

// ==================== HEALTH CHECK ====================
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ==================== CLOUDINARY SIGNED UPLOAD ====================
// Frontend calls this to get a signed upload signature — no API secret exposed
app.post('/api/sign-upload', requireAuth, async (req, res) => {
  try {
    const userId = req.user.uid;

    // Check user exists and has upload quota
    const userDoc = await db.collection('users').doc(userId).get();
    if (!userDoc.exists) {
      return res.status(404).json({ error: 'User not found' });
    }

    const userData = userDoc.data();
    const photosLimit = userData.photos_limit;

    // Count existing uploads
    const uploadsSnap = await db.collection('uploads')
      .where('userId', '==', userId)
      .get();

    const uploadCount = uploadsSnap.size;

    if (photosLimit !== 'unlimited' && uploadCount >= photosLimit) {
      return res.status(403).json({ error: `Upload limit reached (${photosLimit} photos)` });
    }

    // Generate Cloudinary signature
    const timestamp = Math.round(new Date().getTime() / 1000);
    const folder = `events-in/${userId}`;

    const paramsToSign = {
      timestamp,
      folder
    };

    const signature = cloudinary.utils.api_sign_request(
      paramsToSign,
      process.env.CLOUDINARY_API_SECRET
    );

    res.json({
      signature,
      timestamp,
      folder,
      cloud_name: cloudinary.config().cloud_name,
      api_key: cloudinary.config().api_key
    });

  } catch (error) {
    console.error('❌ Sign upload error:', error);
    sendInternalError(res, 'Unable to authorize upload');
  }
});

// ==================== SAVE UPLOAD RECORD ====================
// Called after successful Cloudinary upload to save metadata in Firestore
app.post('/api/save-upload', requireAuth, async (req, res) => {
  try {
    const { url, publicId, fileName, fileSize, fileType } = req.body;
    const userId = req.user.uid;

    if (!url || !publicId) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const uploadRef = await db.collection('uploads').add({
      userId,
      url,
      publicId,
      name: fileName || 'photo',
      type: fileType || 'image',
      size: fileSize || 0,
      source: 'cloudinary',
      uploadedAt: admin.firestore.FieldValue.serverTimestamp(),
      timestamp: Date.now()
    });

    res.json({ success: true, uploadId: uploadRef.id });

  } catch (error) {
    console.error('❌ Save upload error:', error);
    sendInternalError(res, 'Unable to save upload');
  }
});

// ==================== DELETE UPLOAD ====================
app.delete('/api/delete-upload', requireAuth, async (req, res) => {
  try {
    const uploadId = normalizeDocumentId(req.body.uploadId);
    const userId = req.user.uid;

    if (!uploadId) {
      return res.status(400).json({ error: 'Invalid upload ID' });
    }

    // Verify the upload belongs to this user
    const uploadDoc = await db.collection('uploads').doc(uploadId).get();
    if (!uploadDoc.exists || uploadDoc.data().userId !== userId) {
      return res.status(403).json({ error: 'Unauthorized' });
    }

    // Delete from Cloudinary
    const storedPublicId = uploadDoc.data().publicId;
    if (!storedPublicId) {
      return res.status(409).json({ error: 'Upload has no associated Cloudinary asset' });
    }

    await cloudinary.uploader.destroy(storedPublicId);

    // Delete from Firestore
    await db.collection('uploads').doc(uploadId).delete();

    res.json({ success: true });

  } catch (error) {
    console.error('❌ Delete upload error:', error);
    sendInternalError(res, 'Unable to delete upload');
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

    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    await db.collection('users').doc(userId).set({
  email,
  plan,
  photos_limit: getPhotoLimit(plan),
  event_name: eventName || 'My Event',
  createdAt: admin.firestore.FieldValue.serverTimestamp(),
  expiresAt: admin.firestore.Timestamp.fromDate(expiresAt),  // <-- added
  isAdmin: false
}, { merge: true });

    res.json({ success: true, userId });

  } catch (error) {
    console.error('❌ Free registration error:', error);
    sendInternalError(res, 'Unable to create account');
  }
});

// ==================== PAYFAST IPN ====================
app.post('/api/payfast-notify', async (req, res) => {
  if (!req.body || Object.keys(req.body).length === 0) {
    console.error('❌ IPN body is empty');
    return res.status(400).send('Invalid IPN');
  }

  // Signature verification
  const { signature, ...data } = req.body;

  const pfParamString = Object.keys(data)
    .sort()
    .filter(key => data[key] !== '' && data[key] !== undefined && data[key] !== null)
    .map(key => `${key}=${encodeURIComponent(String(data[key])).replace(/%20/g, '+')}`)
    .join('&');

  const passphrase = process.env.PAYFAST_PASSPHRASE || '';
  const stringToHash = passphrase
    ? pfParamString + `&passphrase=${encodeURIComponent(passphrase).replace(/%20/g, '+')}`
    : pfParamString;

  const expectedSignature = crypto.createHash('md5').update(stringToHash).digest('hex');

  if (!signature || expectedSignature !== signature) {
    console.warn('⚠️ Invalid PayFast IPN signature — rejecting request');
    return res.status(400).send('Invalid signature');
  }

  if (req.body.payment_status !== 'COMPLETE') {
    console.log('⏭️ Payment not COMPLETE:', req.body.payment_status);
    return res.status(200).send('OK');
  }

  const m_payment_id = normalizePaymentId(req.body.m_payment_id);
  const email = normalizeEmail(req.body.custom_str1);
  const plan = normalizePlan(req.body.custom_str2, PAID_PLANS);
  const { amount_gross } = req.body;

  if (!m_payment_id || !email || !plan) {
    console.error('❌ Invalid required PayFast IPN fields');
    return res.status(400).send('Invalid IPN');
  }

  try {
    await db.collection('pending_payments').doc(m_payment_id).set({
      email,
      plan,
      amount: parseFloat(amount_gross || 0) * 100,
      verified: true,
      receivedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    console.log(`✅ IPN stored — ${email} | Plan: ${plan} | ID: ${m_payment_id}`);
    return res.status(200).send('OK');

  } catch (error) {
    console.error('❌ Firestore IPN write error:', error);
    return res.status(500).send('Server error');
  }
});

// ==================== COMPLETE REGISTRATION AFTER PAYMENT ====================
app.post('/api/complete-registration', paymentStatusLimiter, async (req, res) => {
  const email = normalizeEmail(req.body.email);
  const password = normalizePassword(req.body.password);
  const paymentId = normalizePaymentId(req.body.paymentId);
  const eventName = normalizeText(req.body.eventName, 120);

  if (!email || !password || !paymentId || eventName === null) {
    return res.status(400).json({ error: 'Invalid registration details' });
  }

  try {
    const paymentDoc = await db.collection('pending_payments').doc(paymentId).get();

    if (!paymentDoc.exists || !paymentDoc.data().verified) {
      return res.status(400).json({ error: 'Payment not confirmed yet' });
    }

    const paymentData = paymentDoc.data();
    const plan = normalizePlan(paymentData.plan, PAID_PLANS);
    const { amount } = paymentData;
    if (!plan) {
      console.error('❌ Pending payment contains an invalid plan');
      return res.status(400).json({ error: 'Payment record is invalid' });
    }

    let userId;
    try {
      const existingUser = await admin.auth().getUserByEmail(email);
      userId = existingUser.uid;
    } catch {
      const newUser = await admin.auth().createUser({ email, password, emailVerified: false });
      userId = newUser.uid;
    }

    // Calculate expiry date
    const planDays = getPlanDays(plan);
    const expiresAt = planDays > 0
      ? new Date(Date.now() + planDays * 24 * 60 * 60 * 1000)
      : null;

    await db.collection('users').doc(userId).set({
      email,
      plan,
      photos_limit: getPhotoLimit(plan),
      event_name: eventName || 'My Event',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      expiresAt: expiresAt ? admin.firestore.Timestamp.fromDate(expiresAt) : null,
      isAdmin: false
    }, { merge: true });

    await db.collection('payments').add({
      reference: paymentId,
      email,
      amount,
      status: 'success',
      userId,
      plan,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    await db.collection('pending_payments').doc(paymentId).delete();

    console.log(`✅ Registration complete — ${email} (plan: ${plan})`);
    res.json({ success: true, userId });

  } catch (error) {
    console.error('❌ Complete registration error:', error);
    sendInternalError(res, 'Unable to complete registration');
  }
});

// ==================== CHECK PAYMENT STATUS ====================
app.get('/api/check-payment/:paymentId', paymentStatusLimiter, requireAuth, async (req, res) => {
  try {
    const paymentId = normalizePaymentId(req.params.paymentId);
    if (!paymentId) return res.status(400).json({ error: 'Invalid payment ID' });

    const doc = await db.collection('pending_payments').doc(paymentId).get();
    if (!doc.exists) return res.json({ found: false });

    const payment = doc.data();
    const authenticatedEmail = (req.user.email || '').trim().toLowerCase();
    const paymentEmail = (payment.email || '').trim().toLowerCase();

    if (!authenticatedEmail || authenticatedEmail !== paymentEmail) {
      return res.status(403).json({ error: 'Unauthorized' });
    }

    res.json({ found: true, verified: payment.verified === true });
  } catch (error) {
    console.error('❌ Check payment error:', error);
    sendInternalError(res, 'Unable to check payment status');
  }
});

// All administrative APIs require both a valid Firebase ID token and a
// server-side administrator check against the authenticated user's record.
app.use('/api/admin', requireAuth, requireAdmin);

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
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.SMTP_PORT || '587'),
  secure: false,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
});

async function sendEmail(to, subject, html) {
  try {
    await transporter.sendMail({
      from: `"Events In" <${process.env.SMTP_USER}>`,
      to,
      subject,
      html
    });
    console.log(`✅ Email sent to ${to}: ${subject}`);
  } catch (err) {
    console.error(`❌ Email failed to ${to}:`, err.message);
  }
}

// ==================== CONTACT FORM ====================
app.post('/api/contact', contactLimiter, async (req, res) => {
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
      'info@eventsin.co.za',
      `New contact message from ${name} ${surname || ''}`,
      `
      <div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:2rem;">
        <img src="https://events-in-2ff62.web.app/images/logo.png" style="height:40px;margin-bottom:1.5rem;" />
        <h2 style="color:#1e3a8a;">New Contact Message</h2>
        <p><strong>Name:</strong> ${safeName} ${safeSurname}</p>
        <p><strong>Email:</strong> <a href="mailto:${safeEmail}">${safeEmail}</a></p>
        <p><strong>Message:</strong></p>
        <p style="background:#f9fafb;padding:1rem;border-radius:8px;color:#374151;border-left:4px solid #dc2626;">${safeMessage}</p>
        <p style="color:#9ca3af;font-size:0.85rem;margin-top:2rem;">Events In · South Africa</p>
      </div>
      `
    );

    // Auto-reply to the sender
    await sendEmail(
      email,
      "We've received your message — Events In",
      `
      <div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:2rem;">
        <img src="https://events-in-2ff62.web.app/images/logo.png" style="height:40px;margin-bottom:1.5rem;" />
        <h2 style="color:#1e3a8a;">We got your message!</h2>
        <p style="color:#4b5563;">Hi ${safeName},</p>
        <p style="color:#4b5563;">Thanks for getting in touch with Events In. We've received your message and will get back to you as soon as possible.</p>
        <p style="color:#4b5563;">In the meantime, feel free to explore our <a href="https://events-in-2ff62.web.app/pricing.html" style="color:#dc2626;">pricing plans</a>.</p>
        <p style="color:#9ca3af;font-size:0.85rem;margin-top:2rem;">Events In · South Africa</p>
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
// Called daily by cron — sends reminder to users expiring in 3 days
app.get('/api/cron/send-reminders', async (req, res) => {
  // Verify cron secret so only cron-job.org can trigger this
  const secret = req.headers['x-cron-secret'] || req.query.secret;
  if (secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const now = new Date();
    const in3Days = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
    const in4Days = new Date(now.getTime() + 4 * 24 * 60 * 60 * 1000);

    // Find users expiring in the next 3-4 days
    const snap = await db.collection('users')
      .where('expiresAt', '>=', admin.firestore.Timestamp.fromDate(in3Days))
      .where('expiresAt', '<=', admin.firestore.Timestamp.fromDate(in4Days))
      .get();

    let sent = 0;
    for (const doc of snap.docs) {
      const user = doc.data();
      if (!user.email || !user.expiresAt) continue;

      const expiry = user.expiresAt.toDate().toLocaleDateString('en-ZA');
      await sendEmail(
        user.email,
        'Your Events In gallery expires in 3 days — download your photos!',
        `
        <div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:2rem;">
          <img src="https://events-in-2ff62.web.app/images/logo.png" style="height:40px;margin-bottom:1.5rem;" />
          <h2 style="color:#1e3a8a;">Your gallery expires on ${expiry}</h2>
          <p style="color:#4b5563;">Hi there,</p>
          <p style="color:#4b5563;">Your <strong>Events In</strong> gallery for <strong>${user.event_name || 'your event'}</strong> will expire in <strong>3 days</strong> on <strong>${expiry}</strong>.</p>
          <p style="color:#4b5563;">Please log in and download your photos as a ZIP before they are removed.</p>
          <a href="https://events-in-2ff62.web.app/dashboard.html" 
             style="display:inline-block;background:#dc2626;color:white;padding:0.9rem 2rem;border-radius:10px;text-decoration:none;font-weight:700;margin:1.5rem 0;">
            Download My Photos
          </a>
          <p style="color:#9ca3af;font-size:0.85rem;margin-top:2rem;">Events In · South Africa</p>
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
// Called daily by cron — archives images to admin folder, deletes user uploads
app.get('/api/cron/process-expired', async (req, res) => {
  const secret = req.headers['x-cron-secret'] || req.query.secret;
  if (secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const now = new Date();

    // Find all expired users (expiresAt in the past, plan not free)
    const usersSnap = await db.collection('users')
      .where('expiresAt', '<=', admin.firestore.Timestamp.fromDate(now))
      .where('plan', '!=', 'free')
      .get();

    let processed = 0;
    let archived = 0;
    let errors = 0;

    for (const userDoc of usersSnap.docs) {
      const user = userDoc.data();
      const userId = userDoc.id;

      // Skip if already archived
      if (user.archived) continue;

      try {
        // Get all uploads for this user
        const uploadsSnap = await db.collection('uploads')
          .where('userId', '==', userId)
          .get();

        for (const uploadDoc of uploadsSnap.docs) {
          const upload = uploadDoc.data();
          if (!upload.publicId) continue;

          try {
            // Move image to archive folder in Cloudinary
            const archiveFolder = `events-in-archive/${userId}`;
            const newPublicId = `${archiveFolder}/${upload.publicId.split('/').pop()}`;

            await cloudinary.uploader.rename(upload.publicId, newPublicId, {
              overwrite: true,
              invalidate: true
            });

            // Update Firestore record with new archived URL
            const newUrl = upload.url.replace(
              `events-in/${userId}`,
              archiveFolder
            );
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

        // Mark user as archived
        await userDoc.ref.update({
          archived: true,
          archivedAt: admin.firestore.FieldValue.serverTimestamp()
        });

        // Send expiry notification email
        if (user.email) {
          await sendEmail(
            user.email,
            'Your Events In gallery has expired',
            `
            <div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:2rem;">
              <img src="https://events-in-2ff62.web.app/images/logo.png" style="height:40px;margin-bottom:1.5rem;" />
              <h2 style="color:#1e3a8a;">Your gallery has expired</h2>
              <p style="color:#4b5563;">Hi there,</p>
              <p style="color:#4b5563;">Your <strong>Events In</strong> gallery for <strong>${user.event_name || 'your event'}</strong> has now expired and your photos have been archived.</p>
              <p style="color:#4b5563;">If you still need access to your photos, please contact us and we can assist.</p>
              <p style="color:#4b5563;">Want to start a new event? You can register again at any time.</p>
              <a href="https://events-in-2ff62.web.app/pricing.html"
                 style="display:inline-block;background:#dc2626;color:white;padding:0.9rem 2rem;border-radius:10px;text-decoration:none;font-weight:700;margin:1.5rem 0;">
                Start a New Event
              </a>
              <p style="color:#9ca3af;font-size:0.85rem;margin-top:2rem;">Events In · South Africa</p>
            </div>
            `
          );
        }

        processed++;
      } catch (userErr) {
        console.error(`❌ Failed to process user ${userId}:`, userErr.message);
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
  const plan = normalizePlan(req.body.plan, ADMIN_PLANS);
  const eventName = normalizeText(req.body.eventName, 120);

  if (!email || !password || !plan || eventName === null) {
    return res.status(400).json({ error: 'Invalid event-account details' });
  }

  try {
    let userId;
    try {
      const existingUser = await admin.auth().getUserByEmail(email);
      userId = existingUser.uid;
    } catch {
      const newUser = await admin.auth().createUser({ email, password, emailVerified: false });
      userId = newUser.uid;
    }

    const planDays = getPlanDays(plan);
    const expiresAt = planDays > 0
      ? new Date(Date.now() + planDays * 24 * 60 * 60 * 1000)
      : null;

    await db.collection('users').doc(userId).set({
      email,
      plan,
      photos_limit: plan === 'unlimited' ? 'unlimited' : getPhotoLimit(plan),
      event_name: eventName || 'My Event',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      expiresAt: expiresAt ? admin.firestore.Timestamp.fromDate(expiresAt) : null,
      isAdmin: false,
      isDemo: true
    }, { merge: true });

    console.log(`✅ Admin created event — ${email} (plan: ${plan})`);
    res.json({ success: true, userId });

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
  try {
    const userId = normalizeDocumentId(req.body.userId);
    if (!userId) return res.status(400).json({ error: 'Invalid user ID' });

    // 1. Get user document (for logging)
    const userDoc = await db.collection('users').doc(userId).get();
    if (!userDoc.exists) return res.status(404).json({ error: 'User not found' });
    const userEmail = userDoc.data().email;

    // 2. Delete all uploads from Firestore and Cloudinary
    const uploadsSnap = await db.collection('uploads').where('userId', '==', userId).get();
    for (const doc of uploadsSnap.docs) {
      const upload = doc.data();
      if (upload.publicId) {
        try {
          await cloudinary.uploader.destroy(upload.publicId);
          console.log(`✅ Deleted from Cloudinary: ${upload.publicId}`);
        } catch (cloudErr) {
          console.error(`❌ Failed to delete from Cloudinary: ${upload.publicId}`, cloudErr.message);
        }
      }
      await doc.ref.delete();
    }
    console.log(`🗑️ Deleted ${uploadsSnap.size} upload records for user ${userEmail} (${userId})`);

    // 3. Delete user document from Firestore
    await db.collection('users').doc(userId).delete();

    // 4. Delete user from Firebase Authentication
    try {
      await admin.auth().deleteUser(userId);
      console.log(`🗑️ Deleted user from Auth: ${userEmail} (${userId})`);
    } catch (authErr) {
      console.error(`❌ Failed to delete from Auth: ${authErr.message}`);
      // Continue anyway – the user is removed from Firestore, but Auth record remains.
    }

    res.json({ success: true, message: 'User deleted successfully' });
  } catch (error) {
    console.error('❌ Delete user error:', error);
    sendInternalError(res, 'Unable to delete user');
  }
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
    console.log(`🚀 Events In backend running on port ${PORT}`);
  });
} else {
  module.exports = app;
}
