const express = require('express');
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash } = require('node:crypto');
const multer = require('multer');
const nodemailer = require('nodemailer');
const QRCode = require('qrcode');
const db = require('./lib/database');
const proofStorage = require('./lib/proof-storage');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
let initialization;
const loginFailures = new Map();
const SESSION_TTL = 8 * 60 * 60 * 1000;
const DEFAULT_EVENTS = [
  ['rang','RANG-E-RAQS','Music','2026-12-12T18:30','Jinnah Auditorium',850,300,'NUST Dramatics Club','An evening where classical movement meets a new generation. Live performances, music, and a campus floor made for everyone.','Contact the organizer for verified payment details.'],
  ['mehfil','MEHFIL — E — SUKOON','Qawwali','2026-12-19T19:00','Parade Ground',1200,500,'Music Society NUST','A night of qawwali beneath the Islamabad sky. Gather with the campus community for powerful voices and timeless poetry.','Contact the organizer for verified payment details.'],
  ['makers','MAKE / BREAK','Workshops','2027-01-09T10:00','SADA Studios',400,120,'Design Society','Build something useful, break what you know, and learn by making. A full-day hands-on workshop for curious minds.','Contact the organizer for verified payment details.'],
  ['cup','CAMPUS CUP 27','Sports','2027-01-16T16:00','H-12 Sports Complex',300,800,'Sports Directorate','One campus. Eight teams. One trophy. Claim your spot in the stands and bring the noise for Campus Cup.','Contact the organizer for verified payment details.']
];

app.disable('x-powered-by');
app.use(express.json({ limit: '40kb' }));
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
  const bootstrap = `<script>window.CAMPUSPASS_BOOTSTRAP_EVENTS=${JSON.stringify(initial).replace(/</g, '\\u003c')};</script>`;
  res.type('html').send(file.replace('<!-- CAMPUSPASS_BOOTSTRAP -->', bootstrap));
});
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));
app.use('/vendor', express.static(path.join(__dirname, 'node_modules', 'html5-qrcode'), { maxAge: '1d' }));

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
app.post('/api/bookings', proofUpload.single('proof'), async (req, res) => {
  const { eventId, name, cmsId, phone, email, ticketType = 'Standard', transactionId } = req.body || {};
  const event = await db.one("SELECT * FROM events WHERE id=? AND status='open'", [eventId]);
  if (!event || !text(name, 100) || !text(cmsId, 30) || !text(phone, 30) || !validEmail(email) || !['Standard', 'Student'].includes(ticketType) || !text(transactionId, 100)) {
    return res.status(400).json({ error: 'Enter valid event, name, CMS ID, phone, email and transaction reference.' });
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
      const result = await tx.run(`INSERT INTO bookings(event_id,event_title,buyer_name,buyer_email,cms_id,phone,ticket_type,amount,transaction_id,proof_name,buyer_token_hash)
        VALUES(?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, [eventId, lockedEvent.title, name.trim(), email.trim().toLowerCase(), cmsId.trim(), phone.trim(), ticketType, Number(lockedEvent.price), transactionId.trim(), filename, digest(accessToken)]);
      return Number(result.lastInsertRowid);
    });
    res.status(201).json({ id: bookingId, status: 'pending', accessToken, message: 'Your ticket pass will be shared with you soon.' });
  } catch (error) {
    if (stored) await proofStorage.remove(filename).catch(() => {});
    if (isUniqueViolation(error)) return res.status(409).json({ error: 'That transaction ID has already been submitted.' });
    if (error.status === 409) return res.status(409).json({ error: error.message });
    throw error;
  }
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
  const status = [400, 401, 403, 404, 409, 413, 429].includes(rawStatus) ? rawStatus : 500;
  const message = status === 413 ? 'Upload is too large. Keep the file under 3 MB and try again.'
    : status === 400 ? 'The request body must contain valid data.'
      : status === 409 ? 'The record changed or is no longer available.'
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
