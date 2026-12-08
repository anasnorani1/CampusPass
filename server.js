const express = require('express');
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash, createHmac } = require('node:crypto');
const multer = require('multer');
const nodemailer = require('nodemailer');
const QRCode = require('qrcode');
const Safepay = require('@sfpy/node-core');
const { createClient } = require('@supabase/supabase-js');
const db = require('./lib/database');
const proofStorage = require('./lib/proof-storage');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
let initialization;
const loginFailures = new Map();
const SESSION_TTL = 8 * 60 * 60 * 1000;
const BUYER_SESSION_TTL = 30 * 24 * 60 * 60 * 1000;
const supabaseAuth = process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  : null;
const DEFAULT_EVENTS = [
  ['rang','RANG-E-RAQS','Music','2026-12-12T18:30','Jinnah Auditorium',850,300,'NUST Dramatics Club','An evening where classical movement meets a new generation. Live performances, music, and a campus floor made for everyone.','Contact the organizer for verified payment details.'],
  ['mehfil','MEHFIL — E — SUKOON','Qawwali','2026-12-19T19:00','Parade Ground',1200,500,'Music Society NUST','A night of qawwali beneath the Islamabad sky. Gather with the campus community for powerful voices and timeless poetry.','Contact the organizer for verified payment details.'],
  ['makers','MAKE / BREAK','Workshops','2027-01-09T10:00','SADA Studios',400,120,'Design Society','Build something useful, break what you know, and learn by making. A full-day hands-on workshop for curious minds.','Contact the organizer for verified payment details.'],
  ['cup','CAMPUS CUP 27','Sports','2027-01-16T16:00','H-12 Sports Complex',300,800,'Sports Directorate','One campus. Eight teams. One trophy. Claim your spot in the stands and bring the noise for Campus Cup.','Contact the organizer for verified payment details.']
];

app.disable('x-powered-by');
app.use(express.json({ limit: '40kb', verify(req, _res, buffer) {
  if (req.path === '/api/webhooks/safepay') req.rawBody = Buffer.from(buffer);
} }));
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});
// Vercel rejects function request bodies above 4.5 MB before they reach Express.
// Leave room for multipart boundaries and form fields by capping uploaded files at 3 MiB.
const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
const proofUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });
const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });

async function initialize() {
  if (!initialization) initialization = (async () => {
    await db.ready;
    for (const row of DEFAULT_EVENTS) {
      await db.run(`INSERT INTO events(id,title,category,starts_at,venue,price,ticket_limit,organization,description,payment_details)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`, row);
    }
  })();
  return initialization;
}

app.use(async (_req, _res, next) => {
  try { await initialize(); next(); } catch (error) { next(error); }
});

const text = (value, max = 160) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max;
const validEmail = value => text(value, 254) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const newToken = prefix => `${prefix}-${randomBytes(16).toString('hex').toUpperCase()}`;
const digest = value => createHash('sha256').update(value).digest('hex');
const isUniqueViolation = error => error?.code === '23505' || /unique constraint|duplicate key/i.test(String(error?.message));
const passHash = password => {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
};
const verifyPassword = (password, encoded) => {
  try {
    const [saltHex, hashHex] = encoded.split(':');
    const expected = Buffer.from(hashHex, 'hex');
    const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch { return false; }
};
const getCookie = req => Object.fromEntries((req.headers.cookie || '').split(';').map(x => x.trim()).filter(Boolean).map(x => {
  const i = x.indexOf('=');
  return [x.slice(0, i), (() => { try { return decodeURIComponent(x.slice(i + 1)); } catch { return ''; } })()];
}));
const getUserById = async id => {
  const row = await db.one('SELECT id,email,full_name,role FROM users WHERE id=? AND active=TRUE', [id]);
  return row ? { id: Number(row.id), email: row.email, name: row.full_name, role: row.role } : null;
};
async function currentUser(req) {
  const token = getCookie(req).cp_session;
  if (!token) return null;
  const session = await db.one('SELECT user_id FROM sessions WHERE token_hash=? AND expires_at>?', [digest(token), new Date().toISOString()]);
  return session ? getUserById(session.user_id) : null;
}
async function currentBuyer(req) {
  const token = getCookie(req).cp_buyer_session;
  if (!token) return null;
  const row = await db.one(`SELECT b.id,b.email,b.full_name,b.cms_id,b.phone
    FROM buyer_sessions s JOIN buyer_accounts b ON b.id=s.buyer_id
    WHERE s.token_hash=? AND s.expires_at>? AND b.active=TRUE`, [digest(token), new Date().toISOString()]);
  return row ? { id: Number(row.id), email: row.email, name: row.full_name, cmsId: row.cms_id, phone: row.phone } : null;
}
const requireBuyer = async (req, res, next) => {
  try {
    req.buyer = await currentBuyer(req);
    if (!req.buyer) return res.status(401).json({ error: 'Sign in to your CampusPass account to continue.' });
    next();
  } catch (error) { next(error); }
};
async function startBuyerSession(res, buyer) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + BUYER_SESSION_TTL).toISOString();
  await db.run('DELETE FROM buyer_sessions WHERE expires_at<=?', [new Date().toISOString()]);
  await db.run('INSERT INTO buyer_sessions(token_hash,buyer_id,expires_at) VALUES(?,?,?)', [digest(token), buyer.id, expiresAt]);
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `cp_buyer_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${BUYER_SESSION_TTL / 1000}${secure}`);
}
const requireRole = (...roles) => async (req, res, next) => {
  try {
    req.user = await currentUser(req);
    if (!req.user) return res.status(401).json({ error: 'Please sign in to continue.' });
    if (roles.length && !roles.includes(req.user.role)) return res.status(403).json({ error: 'Your account is not allowed to perform this action.' });
    next();
  } catch (error) { next(error); }
};

const publicBooking = row => ({
  id: Number(row.id), eventId: row.event_id, eventTitle: row.event_title,
  name: row.buyer_name, email: row.buyer_email, cmsId: row.cms_id, phone: row.phone,
  ticketType: row.ticket_type, amount: Number(row.amount), transactionId: row.transaction_id,
  proofName: row.proof_name, status: row.status, ticketToken: row.ticket_token,
  saleSource: row.sale_source, paymentMethod: row.payment_method,
  sellerId: row.seller_user_id == null ? null : Number(row.seller_user_id),
  bankMatch: row.bank_match, emailStatus: row.email_status,
  rejectionNote: row.rejection_note, createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
});

async function remainingFor(eventId, connection = db) {
  const event = await connection.one('SELECT ticket_limit FROM events WHERE id=?', [eventId]);
  if (!event) return 0;
  const sold = await connection.one("SELECT COUNT(*) AS n FROM bookings WHERE event_id=? AND status IN ('pending','approved')", [eventId]);
  return Math.max(0, Number(event.ticket_limit) - Number(sold.n));
}

function publicEvent(row, remaining) {
  const [year, month, day] = row.starts_at.slice(0, 10).split('-').map(Number);
  const [hour, minute] = row.starts_at.slice(11, 16).split(':').map(Number);
  const h = hour % 12 || 12;
  const time = `${h}:${String(minute).padStart(2, '0')} ${hour >= 12 ? 'PM' : 'AM'}`;
  const left = remaining ?? 0;
  return {
    ...row, cat: row.category, org: row.organization, desc: row.description,
    price: Number(row.price), ticketLimit: Number(row.ticket_limit), remaining: left,
    availability: left === 0 ? 'SOLD OUT' : `${left} PASSES LEFT`, tone: row.id,
    n: String(DEFAULT_EVENTS.findIndex(x => x[0] === row.id) + 1 || 1).padStart(2, '0'),
    date: new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric', timeZone: 'UTC' }).toUpperCase(),
    time
  };
}
async function decorateEvents(rows) {
  return Promise.all(rows.map(async row => publicEvent(row, await remainingFor(row.id))));
}

app.get('/', async (_req, res) => {
  const file = await fs.readFile(path.join(__dirname, 'views', 'index.html'), 'utf8');
  const rows = await db.many("SELECT * FROM events WHERE status='open' ORDER BY starts_at");
  const initial = await decorateEvents(rows);
  const publicAuth = process.env.SUPABASE_URL && (process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY)
    ? { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY }
    : null;
  const bootstrap = `<script>window.CAMPUSPASS_BOOTSTRAP_EVENTS=${JSON.stringify(initial).replace(/</g, '\\u003c')};window.CAMPUSPASS_AUTH=${JSON.stringify(publicAuth).replace(/</g, '\\u003c')};</script>${publicAuth ? '<script src="/vendor/supabase/supabase.js" defer></script>' : ''}`;
  res.type('html').send(file.replace('<!-- CAMPUSPASS_BOOTSTRAP -->', bootstrap));
});
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));
app.use('/vendor', express.static(path.join(__dirname, 'node_modules', 'html5-qrcode'), { maxAge: '1d' }));
app.use('/vendor/supabase', express.static(path.join(__dirname, 'node_modules', '@supabase', 'supabase-js', 'dist', 'umd'), { maxAge: '1d' }));

async function deliverTicket(booking, token, isRejection = false) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_FROM) return 'not-configured';
  try {
    const transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT) || 587,
      secure: process.env.SMTP_SECURE === 'true',
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined
    });
    const attachments = [];
    if (!isRejection) {
      const png = await QRCode.toBuffer(token, { width: 360, margin: 2 });
      attachments.push({ filename: 'campuspass-qr.png', content: png, cid: 'campuspass-ticket' });
    }
    await transport.sendMail({
      from: process.env.SMTP_FROM, to: booking.buyer_email,
      subject: isRejection ? `CampusPass payment could not be verified: ${booking.event_title}` : `Your CampusPass ticket: ${booking.event_title}`,
      text: isRejection
        ? `Your transaction could not be verified. Contact ${process.env.SUPPORT_PHONE || 'the event organizer'} with reference ${booking.transaction_id}.`
        : `Your payment is verified for ${booking.event_title}. Show the attached QR at the gate. Ticket holder: ${booking.buyer_name}.`,
      html: isRejection
        ? `<p>Your transaction could not be verified.</p><p>Contact ${escapeHtml(process.env.SUPPORT_PHONE || 'the event organizer')} with reference ${escapeHtml(booking.transaction_id)}.</p>`
        : `<p>Your payment is verified for <strong>${escapeHtml(booking.event_title)}</strong>.</p><p>Ticket holder: ${escapeHtml(booking.buyer_name)}</p><img src="cid:campuspass-ticket" alt="One-time entry QR code">`,
      attachments
    });
    return 'sent';
  } catch (error) {
    console.error('Ticket email failed:', error.message);
    return 'failed';
  }
}

async function finalizeReview(bookingId, status, note = '') {
  const booking = await db.one('SELECT * FROM bookings WHERE id=?', [bookingId]);
  if (!booking) throw Object.assign(new Error('Booking not found.'), { status: 404 });
  const issuedToken = status === 'approved' ? newToken('CP') : null;
  const changed = await db.run("UPDATE bookings SET status=?,ticket_token=?,rejection_note=? WHERE id=? AND status='pending' RETURNING id", [status, issuedToken, note || null, bookingId]);
  if (!changed.changes) throw Object.assign(new Error('This booking has already been reviewed.'), { status: 409 });
  const current = await db.one('SELECT * FROM bookings WHERE id=?', [bookingId]);
  const emailStatus = await deliverTicket(current, issuedToken, status === 'rejected');
  await db.run('UPDATE bookings SET email_status=? WHERE id=?', [emailStatus, bookingId]);
  return { status, ticketToken: issuedToken, emailStatus };
}

function safepayClient() {
  if (!process.env.SAFEPAY_SECRET_KEY || !process.env.SAFEPAY_PUBLIC_KEY || !process.env.SAFEPAY_WEBHOOK_SECRET) {
    throw Object.assign(new Error('Card testing is not configured yet. Add the Safepay sandbox keys to the deployment environment.'), { status: 503 });
  }
  // Keep this integration locked to the sandbox while the project is being tested.
  return Safepay(process.env.SAFEPAY_SECRET_KEY, {
    authType: 'secret', host: 'https://sandbox.api.getsafepay.com'
  });
}

function appBaseUrl(req) {
  const configured = process.env.CAMPUSPASS_BASE_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '');
  const base = configured || (req.hostname === 'localhost' || req.hostname === '127.0.0.1' ? `${req.protocol}://${req.get('host')}` : '');
  if (!base) throw Object.assign(new Error('Set CAMPUSPASS_BASE_URL to the public CampusPass URL before starting card checkout.'), { status: 503 });
  return base.replace(/\/$/, '');
}

async function completeCardPayment(tracker, amountMinor, currency, orderId) {
  const payment = await db.one(`SELECT p.*, b.status AS booking_status, b.amount AS booking_amount
    FROM card_payments p JOIN bookings b ON b.id=p.booking_id WHERE p.tracker_token=?`, [tracker]);
  if (!payment) return { found: false };
  if (Number(amountMinor) !== Number(payment.amount_minor) || currency !== payment.currency || String(orderId) !== String(payment.booking_id)) {
    throw Object.assign(new Error('The payment confirmation did not match the CampusPass order.'), { status: 400 });
  }
  if (payment.status === 'paid' || payment.booking_status === 'approved') return { found: true, status: 'paid', bookingId: Number(payment.booking_id) };
  const token = newToken('CP');
  const issued = await db.transaction(async tx => {
    const claimed = await tx.run("UPDATE card_payments SET status='paid',updated_at=CURRENT_TIMESTAMP WHERE tracker_token=? AND status<>'paid' RETURNING booking_id", [tracker]);
    if (!claimed.changes) return null;
    const approved = await tx.run("UPDATE bookings SET status='approved',ticket_token=?,bank_match='matched' WHERE id=? AND status='pending' RETURNING id", [token, payment.booking_id]);
    return approved.changes ? Number(approved.lastInsertRowid) : null;
  });
  if (issued) {
    const booking = await db.one('SELECT * FROM bookings WHERE id=?', [issued]);
    const emailStatus = await deliverTicket(booking, token, false);
    await db.run('UPDATE bookings SET email_status=? WHERE id=?', [emailStatus, issued]);
  }
  const current = await db.one('SELECT status FROM bookings WHERE id=?', [payment.booking_id]);
  return { found: true, status: current?.status === 'approved' ? 'paid' : 'pending', bookingId: Number(payment.booking_id) };
}

app.post('/api/card-checkouts', requireBuyer, async (req, res) => {
  const { eventId } = req.body || {};
  const { name, cmsId, phone, email } = req.buyer;
  if (!text(eventId, 80)) return res.status(400).json({ error: 'Choose a valid event.' });
  const client = safepayClient();
  const baseUrl = appBaseUrl(req);
  const transactionId = `SAFEPAY-${randomUUID()}`;
  const bookingId = await db.transaction(async tx => {
    const event = await tx.one("SELECT * FROM events WHERE id=? AND status='open'" + db.lockClause, [eventId]);
    if (!event) throw Object.assign(new Error('This event is not available for booking.'), { status: 404 });
    if (await remainingFor(eventId, tx) < 1) throw Object.assign(new Error('This event has sold out.'), { status: 409 });
    const row = await tx.run(`INSERT INTO bookings(event_id,event_title,buyer_name,buyer_email,cms_id,phone,ticket_type,amount,transaction_id,buyer_account_id,payment_method)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, [eventId, event.title, name, email, cmsId, phone, 'Standard', Number(event.price), transactionId, req.buyer.id, 'card']);
    return Number(row.lastInsertRowid);
  });
  try {
    const result = await client.payments.session.setup({
      merchant_api_key: process.env.SAFEPAY_PUBLIC_KEY,
      intent: 'CYBERSOURCE', mode: 'payment', entry_mode: 'raw', currency: 'PKR',
      amount: Number((await db.one('SELECT amount FROM bookings WHERE id=?', [bookingId])).amount) * 100,
      metadata: { order_id: String(bookingId) }, include_fees: false
    });
    const tracker = result?.data?.tracker?.token;
    if (!tracker) throw new Error('Safepay did not return a payment session. Please try again.');
    const auth = await client.client.passport.create();
    const checkoutUrl = client.checkout.createCheckoutUrl({
      env: 'sandbox', tbt: auth?.data, tracker, source: 'hosted',
      redirect_url: `${baseUrl}/?payment=return#payment-result`,
      cancel_url: `${baseUrl}/?payment=cancelled#payment-result`
    });
    const amount = await db.one('SELECT amount FROM bookings WHERE id=?', [bookingId]);
    await db.run(`INSERT INTO card_payments(tracker_token,booking_id,amount_minor,currency,status)
      VALUES(?,?,?,?, 'pending')`, [tracker, bookingId, Number(amount.amount) * 100, 'PKR']);
    res.status(201).json({ checkoutUrl, tracker, bookingId });
  } catch (error) {
    await db.run("UPDATE bookings SET status='rejected',rejection_note='Card checkout could not be started' WHERE id=? AND status='pending'", [bookingId]).catch(() => {});
    throw error;
  }
});

app.get('/api/card-payments/:tracker', requireBuyer, async (req, res) => {
  if (!/^track_[a-zA-Z0-9-]{20,100}$/.test(req.params.tracker)) return res.status(400).json({ error: 'Invalid payment reference.' });
  const payment = await db.one(`SELECT p.*, b.status AS booking_status FROM card_payments p
    JOIN bookings b ON b.id=p.booking_id WHERE p.tracker_token=? AND b.buyer_account_id=?`, [req.params.tracker, req.buyer.id]);
  if (!payment) return res.status(404).json({ error: 'Payment session not found.' });
  if (payment.status !== 'paid') {
    const client = safepayClient();
    const outcome = await client.reporter.payments.fetch(req.params.tracker);
    const tracker = outcome?.data?.tracker;
    if (tracker?.state === 'TRACKER_ENDED') {
      const totals = tracker.purchase_totals || {};
      const settled = totals.quote_amount || totals.base_amount || {};
      // This tracker was loaded from our own database mapping, so the mapped booking ID
      // is authoritative even if Safepay omits metadata from its status response.
      await completeCardPayment(req.params.tracker, settled.amount, settled.currency, payment.booking_id);
    } else if (['TRACKER_FAILED','TRACKER_EXPIRED','TRACKER_CANCELLED'].includes(tracker?.state)) {
      await db.run("UPDATE card_payments SET status='failed',updated_at=CURRENT_TIMESTAMP WHERE tracker_token=? AND status='pending'", [req.params.tracker]);
    }
  }
  const current = await db.one(`SELECT p.status,b.status AS booking_status,b.id AS booking_id FROM card_payments p
    JOIN bookings b ON b.id=p.booking_id WHERE p.tracker_token=?`, [req.params.tracker]);
  res.json({ status: current.booking_status === 'approved' ? 'paid' : current.status, bookingId: Number(current.booking_id) });
});

app.post('/api/webhooks/safepay', async (req, res) => {
  const secret = process.env.SAFEPAY_WEBHOOK_SECRET;
  const signature = req.get('X-SFPY-SIGNATURE') || '';
  if (!secret || !req.rawBody || !/^[a-f0-9]{128}$/i.test(signature)) return res.status(400).json({ error: 'Invalid webhook signature.' });
  const expected = createHmac('sha512', secret).update(req.rawBody).digest();
  const received = Buffer.from(signature, 'hex');
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return res.status(400).json({ error: 'Invalid webhook signature.' });
  const event = req.body;
  const data = event?.data || {};
  if (event?.type === 'payment.succeeded') {
    const stored = await db.one('SELECT booking_id FROM card_payments WHERE tracker_token=?', [data.tracker]);
    if (stored && Number(data.metadata?.order_id) === Number(stored.booking_id)) {
      await completeCardPayment(data.tracker, data.amount, data.currency, data.metadata.order_id);
    }
  } else if (event?.type === 'payment.failed' && data.tracker) {
    await db.run("UPDATE card_payments SET status='failed',updated_at=CURRENT_TIMESTAMP WHERE tracker_token=? AND status='pending'", [data.tracker]);
  }
  res.sendStatus(200);
});

app.get('/api/health', async (_req, res) => {
  await db.one('SELECT 1 AS ok');
  res.json({ status: 'ok', database: db.isPostgres ? 'supabase-postgres' : 'local-sqlite' });
});
app.get('/api/me', async (req, res) => res.json({ user: await currentUser(req) }));
app.post('/api/login', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = req.body?.password;
  const ip = req.ip || req.socket.remoteAddress;
  const fail = loginFailures.get(ip) || { count: 0, until: 0 };
  if (fail.until > Date.now()) return res.status(429).json({ error: 'Too many sign-in attempts. Wait 10 minutes and try again.' });
  const user = await db.one('SELECT * FROM users WHERE email=? AND active=TRUE', [email]);
  if (!user || typeof password !== 'string' || !verifyPassword(password, user.password_hash)) {
    fail.count++;
    if (fail.count >= 8) { fail.count = 0; fail.until = Date.now() + 10 * 60 * 1000; }
    loginFailures.set(ip, fail);
    return res.status(401).json({ error: 'Email or password is incorrect.' });
  }
  loginFailures.delete(ip);
  const sessionToken = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL).toISOString();
  await db.run('DELETE FROM sessions WHERE expires_at<=?', [new Date().toISOString()]);
  await db.run('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)', [digest(sessionToken), Number(user.id), expiresAt]);
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `cp_session=${encodeURIComponent(sessionToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL / 1000}${secure}`);
  res.json({ user: { id: Number(user.id), email: user.email, name: user.full_name, role: user.role } });
});
app.post('/api/logout', async (req, res) => {
  const token = getCookie(req).cp_session;
  if (token) await db.run('DELETE FROM sessions WHERE token_hash=?', [digest(token)]);
  res.setHeader('Set-Cookie', 'cp_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});
app.post('/api/buyer/register', async (req, res) => {
  const { email, password, fullName, cmsId, phone } = req.body || {};
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!validEmail(normalizedEmail) || !text(fullName, 100) || !text(cmsId, 30) || !text(phone, 30) || typeof password !== 'string' || password.length < 12 || password.length > 200) {
    return res.status(400).json({ error: 'Enter your name, valid email, CMS ID, phone number, and a password of at least 12 characters.' });
  }
  try {
    const inserted = await db.run(`INSERT INTO buyer_accounts(email,full_name,cms_id,phone,password_hash)
      VALUES(?,?,?,?,?) RETURNING id`, [normalizedEmail, fullName.trim(), cmsId.trim(), phone.trim(), passHash(password)]);
    const buyer = { id: Number(inserted.lastInsertRowid), email: normalizedEmail, name: fullName.trim(), cmsId: cmsId.trim(), phone: phone.trim() };
    await startBuyerSession(res, buyer);
    res.status(201).json({ buyer });
  } catch (error) {
    if (isUniqueViolation(error)) return res.status(409).json({ error: 'An account with this email already exists. Sign in instead.' });
    throw error;
  }
});
app.post('/api/buyer/login', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = req.body?.password;
  const ip = req.ip || req.socket.remoteAddress;
  const fail = loginFailures.get(`buyer:${ip}`) || { count: 0, until: 0 };
  if (fail.until > Date.now()) return res.status(429).json({ error: 'Too many sign-in attempts. Wait 10 minutes and try again.' });
  const row = await db.one('SELECT * FROM buyer_accounts WHERE email=? AND active=TRUE', [email]);
  if (!row || typeof password !== 'string' || !verifyPassword(password, row.password_hash)) {
    fail.count++;
    if (fail.count >= 8) { fail.count = 0; fail.until = Date.now() + 10 * 60 * 1000; }
    loginFailures.set(`buyer:${ip}`, fail);
    return res.status(401).json({ error: 'Email or password is incorrect.' });
  }
  loginFailures.delete(`buyer:${ip}`);
  const buyer = { id: Number(row.id), email: row.email, name: row.full_name, cmsId: row.cms_id, phone: row.phone };
  await startBuyerSession(res, buyer);
  res.json({ buyer });
});
app.post('/api/buyer/google', async (req, res) => {
  if (!supabaseAuth) return res.status(503).json({ error: 'Google sign-in is not configured yet. Set the Supabase URL and server secret key.' });
  const accessToken = req.body?.accessToken;
  if (typeof accessToken !== 'string' || accessToken.length > 8192) return res.status(400).json({ error: 'Google sign-in session is missing. Please try again.' });
  const { data, error } = await supabaseAuth.auth.getUser(accessToken);
  const user = data?.user;
  const providers = user?.app_metadata?.providers || [user?.app_metadata?.provider];
  if (error || !user?.email || !user.email_confirmed_at || !providers.includes('google')) {
    return res.status(401).json({ error: 'Could not verify your Google account. Please try signing in again.' });
  }

  const email = user.email.trim().toLowerCase();
  let existing = await db.one('SELECT * FROM buyer_accounts WHERE email=?', [email]);
  if (existing && !existing.active) return res.status(403).json({ error: 'This CampusPass account is disabled. Contact the event team.' });
  if (!existing && (!text(req.body?.cmsId, 30) || !text(req.body?.phone, 30))) {
    return res.json({ needsProfile: true, profile: {
      email,
      fullName: String(user.user_metadata?.full_name || user.user_metadata?.name || '').trim().slice(0, 100)
    } });
  }

  if (!existing) {
    const fullName = String(req.body?.fullName || user.user_metadata?.full_name || user.user_metadata?.name || '').trim();
    if (!text(fullName, 100) || !text(req.body?.cmsId, 30) || !text(req.body?.phone, 30)) {
      return res.status(400).json({ error: 'Enter your full name, NUST CMS ID, and phone number to finish creating your account.' });
    }
    try {
      const inserted = await db.run(`INSERT INTO buyer_accounts(email,full_name,cms_id,phone,password_hash)
        VALUES(?,?,?,?,?) RETURNING id`, [email, fullName, req.body.cmsId.trim(), req.body.phone.trim(), passHash(randomBytes(48).toString('hex'))]);
      existing = { id: inserted.lastInsertRowid, email, full_name: fullName, cms_id: req.body.cmsId.trim(), phone: req.body.phone.trim(), active: true };
    } catch (insertError) {
      if (!isUniqueViolation(insertError)) throw insertError;
      existing = await db.one('SELECT * FROM buyer_accounts WHERE email=? AND active=TRUE', [email]);
      if (!existing) return res.status(409).json({ error: 'A CampusPass account with this email already exists. Sign in again.' });
    }
  }

  const buyer = { id: Number(existing.id), email: existing.email, name: existing.full_name, cmsId: existing.cms_id, phone: existing.phone };
  await startBuyerSession(res, buyer);
  res.json({ buyer });
});
app.get('/api/buyer/me', async (req, res) => res.json({ buyer: await currentBuyer(req) }));
app.post('/api/buyer/logout', async (req, res) => {
  const token = getCookie(req).cp_buyer_session;
  if (token) await db.run('DELETE FROM buyer_sessions WHERE token_hash=?', [digest(token)]);
  res.setHeader('Set-Cookie', 'cp_buyer_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/events', async (req, res) => {
  const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
  const rows = await db.many(`SELECT * FROM events WHERE status='open'
    AND (?='' OR category=?)
    AND (?='' OR LOWER(title) LIKE '%' || LOWER(?) || '%' OR LOWER(organization) LIKE '%' || LOWER(?) || '%')
    ORDER BY starts_at`, [category, category, q, q, q]);
  res.json(await decorateEvents(rows));
});
app.get('/api/admin/events', requireRole('admin'), async (_req, res) => {
  res.json(await decorateEvents(await db.many('SELECT * FROM events ORDER BY starts_at')));
});
app.get('/api/marketing/events', requireRole('marketing'), async (req, res) => {
  const rows = await db.many("SELECT e.* FROM events e JOIN event_marketing a ON a.event_id=e.id WHERE a.user_id=? AND e.status='open' ORDER BY e.starts_at", [req.user.id]);
  res.json(await decorateEvents(rows));
});
app.get('/api/events/:id', async (req, res) => {
  const event = await db.one("SELECT * FROM events WHERE id=? AND status='open'", [req.params.id]);
  if (!event) return res.status(404).json({ error: 'Event not found.' });
  res.json(publicEvent(event, await remainingFor(event.id)));
});

function eventInput(body) {
  const row = {
    id: body.id, title: body.title?.trim(), category: body.category?.trim(), starts_at: body.startsAt,
    venue: body.venue?.trim(), price: Number(body.price), ticket_limit: Number(body.ticketLimit),
    organization: body.organization?.trim(), description: body.description?.trim(), payment_details: body.paymentDetails?.trim() || ''
  };
  if (!text(row.title, 120) || !text(row.category, 60) || !text(row.starts_at, 40) || Number.isNaN(Date.parse(row.starts_at)) || !text(row.venue, 120)
    || !Number.isSafeInteger(row.price) || row.price < 0 || !Number.isSafeInteger(row.ticket_limit) || row.ticket_limit < 1
    || !text(row.organization, 120) || !text(row.description, 1200)) return null;
  return row;
}
app.post('/api/events', requireRole('admin'), async (req, res) => {
  const row = eventInput(req.body || {});
  if (!row) return res.status(400).json({ error: 'Complete valid event details, price and ticket limit.' });
  const id = text(row.id, 50) ? row.id.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-') : randomUUID().slice(0, 8);
  try {
    await db.run('INSERT INTO events(id,title,category,starts_at,venue,price,ticket_limit,organization,description,payment_details) VALUES(?,?,?,?,?,?,?,?,?,?)', [id, row.title, row.category, row.starts_at, row.venue, row.price, row.ticket_limit, row.organization, row.description, row.payment_details]);
    res.status(201).json(publicEvent(await db.one('SELECT * FROM events WHERE id=?', [id]), await remainingFor(id)));
  } catch (error) { if (isUniqueViolation(error)) return res.status(409).json({ error: 'That event ID is already in use.' }); throw error; }
});
app.patch('/api/events/:id', requireRole('admin'), async (req, res) => {
  const row = eventInput(req.body || {});
  if (!row) return res.status(400).json({ error: 'Complete valid event details, price and ticket limit.' });
  const event = await db.one('SELECT * FROM events WHERE id=?', [req.params.id]);
  if (!event) return res.status(404).json({ error: 'Event not found.' });
  const sold = Number((await db.one("SELECT COUNT(*) AS n FROM bookings WHERE event_id=? AND status IN ('pending','approved')", [event.id])).n);
  if (row.ticket_limit < sold) return res.status(409).json({ error: `Ticket limit cannot be below ${sold} active bookings.` });
  await db.run('UPDATE events SET title=?,category=?,starts_at=?,venue=?,price=?,ticket_limit=?,organization=?,description=?,payment_details=? WHERE id=?', [row.title, row.category, row.starts_at, row.venue, row.price, row.ticket_limit, row.organization, row.description, row.payment_details, event.id]);
  res.json(publicEvent(await db.one('SELECT * FROM events WHERE id=?', [event.id]), await remainingFor(event.id)));
});
app.delete('/api/events/:id', requireRole('admin'), async (req, res) => {
  const count = Number((await db.one('SELECT COUNT(*) AS n FROM bookings WHERE event_id=?', [req.params.id])).n);
  if (count) return res.status(409).json({ error: 'Events with booking history cannot be deleted. Close the event instead.' });
  const result = await db.run('DELETE FROM events WHERE id=?', [req.params.id]);
  if (!result.changes) return res.status(404).json({ error: 'Event not found.' });
  res.json({ ok: true });
});
app.patch('/api/events/:id/status', requireRole('admin'), async (req, res) => {
  if (!['open', 'closed'].includes(req.body?.status)) return res.status(400).json({ error: 'Status must be open or closed.' });
  const result = await db.run('UPDATE events SET status=? WHERE id=?', [req.body.status, req.params.id]);
  if (!result.changes) return res.status(404).json({ error: 'Event not found.' });
  res.json({ status: req.body.status });
});

function proofType(buffer) {
  const signature = buffer.subarray(0, 8);
  if (signature.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { extension: '.png', mime: 'image/png' };
  if (signature[0] === 255 && signature[1] === 216 && signature[2] === 255) return { extension: '.jpg', mime: 'image/jpeg' };
  if (buffer.subarray(0, 5).toString() === '%PDF-') return { extension: '.pdf', mime: 'application/pdf' };
  return null;
}
app.post('/api/bookings', requireBuyer, proofUpload.single('proof'), async (req, res) => {
  const { eventId, transactionId } = req.body || {};
  const { name, cmsId, phone, email } = req.buyer;
  const ticketType = 'Standard';
  const event = await db.one("SELECT * FROM events WHERE id=? AND status='open'", [eventId]);
  if (!event || !text(transactionId, 100)) {
    return res.status(400).json({ error: 'Choose an available event and enter the payment transaction reference.' });
  }
  if (!req.file) return res.status(400).json({ error: 'Upload a payment screenshot as PNG, JPG or PDF (maximum 3 MB).' });
  const fileType = proofType(req.file.buffer);
  if (!fileType) return res.status(400).json({ error: 'The uploaded file is not a valid PNG, JPG or PDF.' });
  const accessToken = newToken('CP-ACCESS');
  const filename = `${randomUUID()}${fileType.extension}`;
  let stored = false;
  try {
    await proofStorage.save(filename, req.file.buffer, fileType.mime);
    stored = true;
    const bookingId = await db.transaction(async tx => {
      const lockedEvent = await tx.one("SELECT * FROM events WHERE id=? AND status='open'" + db.lockClause, [eventId]);
      if (!lockedEvent) throw Object.assign(new Error('Event not found.'), { status: 404 });
      if (await remainingFor(eventId, tx) < 1) throw Object.assign(new Error('This event has sold out.'), { status: 409 });
      const result = await tx.run(`INSERT INTO bookings(event_id,event_title,buyer_name,buyer_email,cms_id,phone,ticket_type,amount,transaction_id,proof_name,buyer_account_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, [eventId, lockedEvent.title, name, email, cmsId, phone, ticketType, Number(lockedEvent.price), transactionId.trim(), filename, req.buyer.id]);
      return Number(result.lastInsertRowid);
    });
    res.status(201).json({ id: bookingId, status: 'pending', message: 'Your booking was saved to your CampusPass account.' });
  } catch (error) {
    if (stored) await proofStorage.remove(filename).catch(() => {});
    if (isUniqueViolation(error)) return res.status(409).json({ error: 'That transaction ID has already been submitted.' });
    if (error.status === 409) return res.status(409).json({ error: error.message });
    throw error;
  }
});
app.get('/api/my-tickets', requireBuyer, async (req, res) => {
  const rows = await db.many('SELECT * FROM bookings WHERE buyer_account_id=? ORDER BY id DESC', [req.buyer.id]);
  res.json(rows.map(publicBooking));
});
app.post('/api/my-tickets', async (req, res) => {
  const keys = Array.isArray(req.body?.accessTokens) ? req.body.accessTokens.filter(x => typeof x === 'string' && x.length < 100).slice(0, 30) : [];
  if (!keys.length) return res.json([]);
  const hashes = keys.map(digest);
  const placeholders = hashes.map(() => '?').join(',');
  const rows = await db.many(`SELECT * FROM bookings WHERE buyer_token_hash IN (${placeholders}) ORDER BY id DESC`, hashes);
  res.json(rows.map(publicBooking));
});
app.get('/api/bookings', requireRole('admin'), async (_req, res) => res.json((await db.many('SELECT * FROM bookings ORDER BY id DESC')).map(publicBooking)));
app.patch('/api/bookings/:id', requireRole('admin'), async (req, res) => {
  const id = Number(req.params.id);
  const status = req.body?.status;
  if (!Number.isSafeInteger(id) || id < 1 || !['approved', 'rejected'].includes(status)) return res.status(400).json({ error: 'Provide a valid booking ID and status (approved or rejected).' });
  const booking = await db.one('SELECT * FROM bookings WHERE id=?', [id]);
  if (!booking) return res.status(404).json({ error: 'Booking not found.' });
  if (booking.status !== 'pending') return res.status(409).json({ error: 'Only pending bookings can be reviewed.' });
  if (booking.payment_method === 'card') return res.status(409).json({ error: 'Card bookings are verified from Safepay payment confirmations.' });
  const cash = booking.sale_source === 'counter' && booking.payment_method === 'cash';
  if (status === 'approved' && !cash && booking.bank_match !== 'matched' && !text(req.body?.overrideReason, 250)) {
    return res.status(409).json({ error: 'The transaction does not match an imported bank record. A reason is required for manual approval.' });
  }
  res.json(await finalizeReview(id, status, req.body?.overrideReason || ''));
});
app.get('/api/payment-proofs/:id', requireRole('admin'), async (req, res) => {
  const row = await db.one('SELECT proof_name FROM bookings WHERE id=?', [Number(req.params.id)]);
  if (!row?.proof_name) return res.status(404).json({ error: 'Payment proof not found.' });
  const extension = path.extname(row.proof_name).toLowerCase();
  const mime = extension === '.png' ? 'image/png' : extension === '.jpg' || extension === '.jpeg' ? 'image/jpeg' : extension === '.pdf' ? 'application/pdf' : 'application/octet-stream';
  res.type(mime).send(await proofStorage.read(row.proof_name));
});

function parseCsv(buffer) {
  const lines = buffer.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(x => x.trim());
  if (lines.length < 2) throw new Error('CSV must include a header and at least one transaction.');
  const split = line => {
    const result = []; let value = ''; let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"' && line[i + 1] === '"' && quoted) { value += '"'; i++; }
      else if (c === '"') quoted = !quoted;
      else if (c === ',' && !quoted) { result.push(value.trim()); value = ''; }
      else value += c;
    }
    result.push(value.trim()); return result;
  };
  const headers = split(lines[0]).map(x => x.toLowerCase().replace(/[\s-]+/g, '_'));
  const txIndex = headers.findIndex(x => ['transaction_id', 'transactionid', 'reference', 'txn_id'].includes(x));
  const amountIndex = headers.findIndex(x => ['amount', 'paid_amount'].includes(x));
  const dateIndex = headers.findIndex(x => ['date', 'transaction_date'].includes(x));
  if (txIndex < 0 || amountIndex < 0) throw new Error('CSV needs transaction_id and amount columns.');
  return lines.slice(1).map(line => {
    const cols = split(line); const amount = Number(cols[amountIndex]?.replace(/[^0-9.]/g, ''));
    if (!text(cols[txIndex], 100) || !Number.isFinite(amount) || amount < 0) throw new Error('CSV contains an invalid transaction ID or amount.');
    return { transactionId: cols[txIndex], amount: Math.round(amount), date: dateIndex >= 0 ? cols[dateIndex] || '' : '' };
  });
}
app.post('/api/bank-records/import', requireRole('admin'), csvUpload.single('bankFile'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a CSV bank record to upload.' });
  let rows;
  try { rows = parseCsv(req.file.buffer); } catch (error) { return res.status(400).json({ error: error.message }); }
  let matched = 0; let unmatched = 0;
  await db.transaction(async tx => {
    for (const row of rows) {
      await tx.run(`INSERT INTO bank_transactions(transaction_id,amount,transaction_date) VALUES(?,?,?)
        ON CONFLICT(transaction_id) DO UPDATE SET amount=EXCLUDED.amount,transaction_date=EXCLUDED.transaction_date,imported_at=CURRENT_TIMESTAMP`, [row.transactionId, row.amount, row.date]);
      const booking = await tx.one("SELECT id,amount FROM bookings WHERE transaction_id=? AND status='pending'", [row.transactionId]);
      if (booking) {
        const state = Number(booking.amount) === row.amount ? 'matched' : 'mismatch';
        await tx.run('UPDATE bookings SET bank_match=? WHERE id=?', [state, booking.id]);
        if (state === 'matched') matched++; else unmatched++;
      }
    }
  });
  res.json({ imported: rows.length, matched, unmatched, message: 'Records imported. Review matches before issuing passes.' });
});

app.post('/api/users', requireRole('admin'), async (req, res) => {
  const { email, fullName, role, password, eventIds = [] } = req.body || {};
  if (!validEmail(email) || !text(fullName, 100) || !['marketing', 'gate'].includes(role) || typeof password !== 'string' || password.length < 12) {
    return res.status(400).json({ error: 'Provide a valid email, name, role, and password of at least 12 characters.' });
  }
  try {
    const id = await db.transaction(async tx => {
      const inserted = await tx.run('INSERT INTO users(email,full_name,role,password_hash) VALUES(?,?,?,?) RETURNING id', [email.trim().toLowerCase(), fullName.trim(), role, passHash(password)]);
      const userId = Number(inserted.lastInsertRowid);
      if (role === 'marketing' && Array.isArray(eventIds)) {
        for (const eventId of eventIds) {
          if (await tx.one('SELECT id FROM events WHERE id=?', [eventId])) await tx.run('INSERT INTO event_marketing(user_id,event_id) VALUES(?,?) ON CONFLICT DO NOTHING', [userId, eventId]);
        }
      }
      return userId;
    });
    res.status(201).json({ id, email: email.trim().toLowerCase(), name: fullName.trim(), role });
  } catch (error) { if (isUniqueViolation(error)) return res.status(409).json({ error: 'An account with that email already exists.' }); throw error; }
});
app.get('/api/users', requireRole('admin'), async (_req, res) => {
  const rows = await db.many('SELECT id,email,full_name AS name,role,active,created_at AS "createdAt" FROM users ORDER BY id');
  res.json(rows.map(row => ({ ...row, id: Number(row.id), active: Boolean(row.active) })));
});
app.patch('/api/users/:id/events', requireRole('admin'), async (req, res) => {
  const id = Number(req.params.id); const ids = req.body?.eventIds;
  if (!Array.isArray(ids) || !await db.one("SELECT id FROM users WHERE id=? AND role='marketing'", [id])) return res.status(400).json({ error: 'Choose a marketing account and a list of events.' });
  await db.transaction(async tx => {
    await tx.run('DELETE FROM event_marketing WHERE user_id=?', [id]);
    for (const eventId of ids) {
      if (await tx.one('SELECT id FROM events WHERE id=?', [eventId])) await tx.run('INSERT INTO event_marketing(user_id,event_id) VALUES(?,?) ON CONFLICT DO NOTHING', [id, eventId]);
    }
  });
  res.json({ ok: true });
});
app.patch('/api/users/:id/active', requireRole('admin'), async (req, res) => {
  if (typeof req.body?.active !== 'boolean') return res.status(400).json({ error: 'Provide active true or false.' });
  const result = await db.run("UPDATE users SET active=? WHERE id=? AND role IN ('marketing','gate')", [db.isPostgres ? req.body.active : Number(req.body.active), Number(req.params.id)]);
  if (!result.changes) return res.status(404).json({ error: 'Staff account not found.' });
  res.json({ active: req.body.active });
});
app.get('/api/admin/stats', requireRole('admin'), async (_req, res) => {
  const counts = await db.many('SELECT status,COUNT(*) AS count FROM bookings GROUP BY status');
  const byStatus = Object.fromEntries(counts.map(x => [x.status, Number(x.count)]));
  const scans = Number((await db.one('SELECT COUNT(*) AS n FROM scans')).n);
  const events = await db.many("SELECT id,title,ticket_limit,(SELECT COUNT(*) FROM bookings b WHERE b.event_id=events.id AND b.status IN ('pending','approved')) AS sold FROM events WHERE status='open'");
  res.json({ pending: byStatus.pending || 0, verified: byStatus.approved || 0, rejected: byStatus.rejected || 0, scanned: scans, events: events.map(row => ({ ...row, ticket_limit: Number(row.ticket_limit), sold: Number(row.sold) })) });
});
app.post('/api/settlements', requireRole('admin'), async (req, res) => {
  const sellerId = Number(req.body?.sellerId); const eventId = req.body?.eventId; const amount = Number(req.body?.amount);
  if (!Number.isSafeInteger(sellerId) || !await db.one("SELECT id FROM users WHERE id=? AND role='marketing'", [sellerId]) || !await db.one('SELECT id FROM events WHERE id=?', [eventId]) || !Number.isSafeInteger(amount) || amount < 0) {
    return res.status(400).json({ error: 'Choose a seller and event, and enter a valid amount.' });
  }
  const out = await db.run('INSERT INTO settlements(seller_user_id,event_id,amount,recorded_by) VALUES(?,?,?,?) RETURNING id', [sellerId, eventId, amount, req.user.id]);
  res.status(201).json({ id: Number(out.lastInsertRowid) });
});
app.get('/api/marketing/summary', requireRole('marketing', 'admin'), async (req, res) => {
  const sellerId = req.user.role === 'admin' ? Number(req.query.sellerId) || 0 : req.user.id;
  const sales = await db.many("SELECT * FROM bookings WHERE seller_user_id=? AND sale_source='counter' ORDER BY id DESC", [sellerId]);
  const cashOwed = sales.filter(x => x.payment_method === 'cash').reduce((sum, item) => sum + Number(item.amount), 0);
  const handedOver = Number((await db.one('SELECT COALESCE(SUM(amount),0) AS amount FROM settlements WHERE seller_user_id=?', [sellerId])).amount);
  res.json({ sales: sales.map(publicBooking), cashOwed, handedOver, shortfall: Math.max(0, cashOwed - handedOver) });
});
app.post('/api/counter-sales', requireRole('marketing'), async (req, res) => {
  const { eventId, name, cmsId, phone, email, method, transactionId } = req.body || {};
  const event = await db.one("SELECT * FROM events WHERE id=? AND status='open'", [eventId]);
  if (!event || !text(name, 100) || !text(cmsId, 30) || !text(phone, 30) || !validEmail(email) || !['cash', 'bank-transfer'].includes(method)) return res.status(400).json({ error: 'Enter valid event, buyer identity and payment method.' });
  if (!await db.one('SELECT 1 FROM event_marketing WHERE user_id=? AND event_id=?', [req.user.id, eventId])) return res.status(403).json({ error: 'Your account is not assigned to this event.' });
  if (method === 'bank-transfer' && !text(transactionId, 100)) return res.status(400).json({ error: 'Enter the bank transaction ID.' });
  const token = method === 'cash' ? newToken('CP') : null;
  let bookingId;
  try {
    bookingId = await db.transaction(async tx => {
      const lockedEvent = await tx.one("SELECT * FROM events WHERE id=? AND status='open'" + db.lockClause, [eventId]);
      if (!lockedEvent) throw Object.assign(new Error('Event not found.'), { status: 404 });
      if (await remainingFor(eventId, tx) < 1) throw Object.assign(new Error('This event has sold out.'), { status: 409 });
      if (method === 'bank-transfer' && await tx.one('SELECT 1 FROM bookings WHERE transaction_id=?', [transactionId.trim()])) throw Object.assign(new Error('That transaction ID has already been used.'), { status: 409 });
      const inserted = await tx.run(`INSERT INTO bookings(event_id,event_title,buyer_name,buyer_email,cms_id,phone,ticket_type,amount,transaction_id,status,ticket_token,sale_source,payment_method,seller_user_id)
        VALUES(?,?,?,?,? ,?,'Counter',?,?,?,?,'counter',?,?) RETURNING id`, [eventId, lockedEvent.title, name.trim(), email.trim().toLowerCase(), cmsId.trim(), phone.trim(), Number(lockedEvent.price), method === 'cash' ? `CASH-${randomBytes(12).toString('hex').toUpperCase()}` : transactionId.trim(), method === 'cash' ? 'approved' : 'pending', token, method, req.user.id]);
      return Number(inserted.lastInsertRowid);
    });
  } catch (error) {
    if (error.status === 409) return res.status(409).json({ error: error.message });
    if (isUniqueViolation(error)) return res.status(409).json({ error: 'That transaction ID has already been used.' });
    throw error;
  }
  const booking = await db.one('SELECT * FROM bookings WHERE id=?', [bookingId]);
  const emailStatus = method === 'cash' ? await deliverTicket(booking, token, false) : 'not-configured';
  await db.run('UPDATE bookings SET email_status=? WHERE id=?', [emailStatus, bookingId]);
  res.status(201).json({ id: bookingId, status: booking.status, ticketToken: token, emailStatus });
});

app.post('/api/scan', requireRole('gate', 'admin'), async (req, res) => {
  const ticketToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  if (!text(ticketToken, 100)) return res.status(400).json({ state: 'invalid', message: 'Enter a valid ticket token.' });
  try {
    const booking = await db.transaction(async tx => {
      const row = await tx.one("SELECT * FROM bookings WHERE ticket_token=? AND status='approved'" + db.lockClause, [ticketToken]);
      if (!row) return null;
      await tx.run('INSERT INTO scans(ticket_token,scanned_by) VALUES(?,?)', [ticketToken, req.user.id]);
      return row;
    });
    if (!booking) return res.status(404).json({ state: 'invalid', message: 'Ticket not found or not verified.' });
    res.json({ state: 'valid', message: 'Valid pass. Compare the photo ID before entry.', name: booking.buyer_name, cmsId: booking.cms_id, event: booking.event_title });
  } catch (error) {
    if (isUniqueViolation(error)) return res.status(409).json({ state: 'duplicate', message: 'This pass has already been scanned.' });
    throw error;
  }
});
app.get('/api/scans', requireRole('gate', 'admin'), async (req, res) => {
  const ownScansOnly = req.user.role !== 'admin';
  const rows = await db.many(`SELECT s.scanned_at, b.event_title, b.buyer_name, b.cms_id, u.full_name AS scanned_by
    FROM scans s
    JOIN bookings b ON b.ticket_token=s.ticket_token
    LEFT JOIN users u ON u.id=s.scanned_by
    ${ownScansOnly ? 'WHERE s.scanned_by=?' : ''}
    ORDER BY s.scanned_at DESC
    LIMIT 200`, ownScansOnly ? [req.user.id] : []);
  res.json(rows);
});
app.get('/api/tickets/:token/qr', async (req, res) => {
  const booking = await db.one("SELECT ticket_token FROM bookings WHERE ticket_token=? AND status='approved'", [req.params.token]);
  if (!booking) return res.status(404).json({ error: 'Verified ticket not found.' });
  res.type('png').send(await QRCode.toBuffer(booking.ticket_token, { width: 320, margin: 2, errorCorrectionLevel: 'M' }));
});
app.post('/api/users/:id/revoke-cash-tickets', requireRole('admin'), async (req, res) => {
  const sellerId = Number(req.params.id); const eventId = req.body?.eventId;
  if (!await db.one("SELECT id FROM users WHERE id=? AND role='marketing'", [sellerId])) return res.status(404).json({ error: 'Marketing account not found.' });
  const owed = Number((await db.one("SELECT COALESCE(SUM(amount),0) AS amount FROM bookings WHERE seller_user_id=? AND event_id=? AND payment_method='cash'", [sellerId, eventId])).amount);
  const handed = Number((await db.one('SELECT COALESCE(SUM(amount),0) AS amount FROM settlements WHERE seller_user_id=? AND event_id=?', [sellerId, eventId])).amount);
  if (owed <= handed) return res.status(409).json({ error: 'This seller has no outstanding cash balance for that event.' });
  const result = await db.run(`UPDATE bookings SET status='rejected',ticket_token=NULL,rejection_note='Revoked: seller cash settlement is outstanding'
    WHERE seller_user_id=? AND event_id=? AND payment_method='cash' AND status='approved'
    AND NOT EXISTS (SELECT 1 FROM scans WHERE scans.ticket_token=bookings.ticket_token)`, [sellerId, eventId]);
  if (!result.changes) return res.status(409).json({ error: 'No unscanned cash tickets are available to revoke. The outstanding balance remains recorded.' });
  res.json({ revoked: result.changes, shortfall: owed - handed });
});

app.use((error, _req, res, _next) => {
  console.error(error);
  const rawStatus = error.status || error.statusCode || 500;
  const status = [400, 401, 403, 404, 409, 413, 429, 503].includes(rawStatus) ? rawStatus : 500;
  const message = status === 413 ? 'Upload is too large. Keep the file under 3 MB and try again.'
    : status === 400 ? 'The request body must contain valid data.'
      : status === 409 ? 'The record changed or is no longer available.'
        : status === 503 ? 'Card checkout is not configured. Add the Safepay sandbox environment variables.'
        : 'The request could not be completed. Please try again.';
  res.status(status).json({ error: message });
});

async function start() {
  await initialize();
  const server = app.listen(PORT, () => console.log(`CampusPass running at http://localhost:${PORT}`));
  const shutdown = async () => {
    server.close(async () => { await db.close(); process.exit(0); });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

module.exports = app;

if (require.main === module) {
  start().catch(error => {
    console.error('CampusPass failed to start:', error.message);
    process.exit(1);
  });
}
