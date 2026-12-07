const express = require('express');
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const multer = require('multer');
const nodemailer = require('nodemailer');
const QRCode = require('qrcode');

const app = express();
const db = new DatabaseSync(process.env.CAMPUSPASS_DB_PATH || path.join(__dirname, 'campuspass.sqlite'));
const PORT = Number(process.env.PORT) || 3000;
const UPLOAD_DIR = process.env.CAMPUSPASS_UPLOAD_DIR || path.join(__dirname, 'private_uploads');
const sessions = new Map();
const loginFailures = new Map();
const SESSION_TTL = 8 * 60 * 60 * 1000;
const DEFAULT_EVENTS = [
  ['rang','RANG-E-RAQS','Music','2026-12-12T18:30','Jinnah Auditorium',850,300,'NUST Dramatics Club','An evening where classical movement meets a new generation. Live performances, music, and a campus floor made for everyone.','Contact the organizer for verified payment details.'],
  ['mehfil','MEHFIL — E — SUKOON','Qawwali','2026-12-19T19:00','Parade Ground',1200,500,'Music Society NUST','A night of qawwali beneath the Islamabad sky. Gather with the campus community for powerful voices and timeless poetry.','Contact the organizer for verified payment details.'],
  ['makers','MAKE / BREAK','Workshops','2027-01-09T10:00','SADA Studios',400,120,'Design Society','Build something useful, break what you know, and learn by making. A full-day hands-on workshop for curious minds.','Contact the organizer for verified payment details.'],
  ['cup','CAMPUS CUP 27','Sports','2027-01-16T16:00','H-12 Sports Complex',300,800,'Sports Directorate','One campus. Eight teams. One trophy. Claim your spot on the stands and bring the noise for Campus Cup.','Contact the organizer for verified payment details.']
];

db.exec('PRAGMA journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL,
    starts_at TEXT NOT NULL, venue TEXT NOT NULL, price INTEGER NOT NULL CHECK(price >= 0),
    ticket_limit INTEGER NOT NULL CHECK(ticket_limit > 0), organization TEXT NOT NULL,
    description TEXT NOT NULL, payment_details TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE,
    full_name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','marketing','gate')),
    password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS event_marketing (
    user_id INTEGER NOT NULL REFERENCES users(id), event_id TEXT NOT NULL REFERENCES events(id),
    PRIMARY KEY(user_id,event_id)
  );
  CREATE TABLE IF NOT EXISTS bookings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL REFERENCES events(id), event_title TEXT NOT NULL,
    buyer_name TEXT NOT NULL, buyer_email TEXT NOT NULL,
    cms_id TEXT, phone TEXT,
    ticket_type TEXT NOT NULL DEFAULT 'Standard', amount INTEGER NOT NULL CHECK(amount >= 0),
    transaction_id TEXT NOT NULL, proof_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
    ticket_token TEXT UNIQUE, buyer_token_hash TEXT,
    sale_source TEXT NOT NULL DEFAULT 'online', payment_method TEXT NOT NULL DEFAULT 'bank-transfer',
    seller_user_id INTEGER REFERENCES users(id), bank_match TEXT NOT NULL DEFAULT 'unmatched',
    email_status TEXT NOT NULL DEFAULT 'not-configured', rejection_note TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS bank_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, transaction_id TEXT NOT NULL UNIQUE,
    amount INTEGER NOT NULL, transaction_date TEXT NOT NULL DEFAULT '',
    imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS scans (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_token TEXT NOT NULL UNIQUE,
    scanned_by INTEGER REFERENCES users(id), scanned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS settlements (
    id INTEGER PRIMARY KEY AUTOINCREMENT, seller_user_id INTEGER NOT NULL REFERENCES users(id),
    event_id TEXT NOT NULL REFERENCES events(id), amount INTEGER NOT NULL CHECK(amount >= 0),
    recorded_by INTEGER NOT NULL REFERENCES users(id), recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

// Migrate the original prototype database in place without discarding bookings.
const existingColumns = table => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
const addColumn = (table, name, definition) => { if (!existingColumns(table).has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`); };
for (const [name, definition] of [
  ['cms_id','TEXT'],['phone','TEXT'],['buyer_token_hash','TEXT'],['sale_source',"TEXT NOT NULL DEFAULT 'online'"],
  ['payment_method',"TEXT NOT NULL DEFAULT 'bank-transfer'"],['seller_user_id','INTEGER REFERENCES users(id)'],
  ['bank_match',"TEXT NOT NULL DEFAULT 'unmatched'"],['email_status',"TEXT NOT NULL DEFAULT 'not-configured'"],['rejection_note','TEXT']
]) addColumn('bookings', name, definition);
addColumn('scans','scanned_by','INTEGER REFERENCES users(id)');
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS scans_ticket_token_unique ON scans(ticket_token)'); } catch (error) { if (!String(error.message).includes('UNIQUE')) throw error; console.warn('Legacy duplicate scans found; duplicate admission will be blocked in application transactions.'); }
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS bookings_transaction_id_unique ON bookings(transaction_id)'); } catch (error) { if (!String(error.message).includes('UNIQUE')) throw error; console.warn('Legacy duplicate transaction IDs found; duplicate submissions will be checked in application transactions.'); }
db.exec('CREATE INDEX IF NOT EXISTS bookings_status_idx ON bookings(status,event_id)');
db.exec('CREATE INDEX IF NOT EXISTS bookings_buyer_token_idx ON bookings(buyer_token_hash)');
const insertEvent = db.prepare(`INSERT OR IGNORE INTO events(id,title,category,starts_at,venue,price,ticket_limit,organization,description,payment_details)
  VALUES(?,?,?,?,?,?,?,?,?,?)`);
for (const row of DEFAULT_EVENTS) insertEvent.run(...row);

app.disable('x-powered-by');
app.use(express.json({ limit: '40kb' }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

const text = (value,max=160) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max;
const validEmail = value => text(value,254) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
const escapeHtml = value => String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const newToken = prefix => `${prefix}-${randomBytes(16).toString('hex').toUpperCase()}`;
const digest = value => createHash('sha256').update(value).digest('hex');
const passHash = password => { const salt=randomBytes(16); return `${salt.toString('hex')}:${scryptSync(password,salt,64).toString('hex')}`; };
const verifyPassword = (password,encoded) => { try { const [saltHex,hashHex]=encoded.split(':');const expected=Buffer.from(hashHex,'hex');const actual=scryptSync(password,Buffer.from(saltHex,'hex'),expected.length);return expected.length===actual.length&&timingSafeEqual(expected,actual); } catch { return false; } };
const getUserById = id => db.prepare('SELECT id,email,full_name,role,active FROM users WHERE id=? AND active=1').get(id);
function currentUser(req) {
  const cookies=Object.fromEntries((req.headers.cookie||'').split(';').map(x=>x.trim()).filter(Boolean).map(x=>{const i=x.indexOf('=');return [x.slice(0,i),(()=>{try{return decodeURIComponent(x.slice(i+1))}catch{return ''}})()]}));
  const session=sessions.get(cookies.cp_session);
  if(!session||session.expires<Date.now()){sessions.delete(cookies.cp_session);return null;}
  return getUserById(session.userId)||null;
}
const requireRole=(...roles)=>(req,res,next)=>{req.user=currentUser(req);if(!req.user)return res.status(401).json({error:'Please sign in to continue.'});if(roles.length&&!roles.includes(req.user.role))return res.status(403).json({error:'Your account is not allowed to perform this action.'});next()};
const publicBooking=row=>({id:Number(row.id),eventId:row.event_id,eventTitle:row.event_title,name:row.buyer_name,email:row.buyer_email,cmsId:row.cms_id,phone:row.phone,ticketType:row.ticket_type,amount:row.amount,transactionId:row.transaction_id,proofName:row.proof_name,status:row.status,ticketToken:row.ticket_token,saleSource:row.sale_source,paymentMethod:row.payment_method,sellerId:row.seller_user_id,bankMatch:row.bank_match,emailStatus:row.email_status,rejectionNote:row.rejection_note,createdAt:row.created_at});
const remainingFor=eventId=>{const event=db.prepare('SELECT ticket_limit FROM events WHERE id=?').get(eventId);if(!event)return 0;const sold=db.prepare("SELECT COUNT(*) AS n FROM bookings WHERE event_id=? AND status IN ('pending','approved')").get(eventId).n;return Math.max(0,event.ticket_limit-sold)};
const publicEvent=row=>{const [year,month,day]=row.starts_at.slice(0,10).split('-').map(Number);const [hour,minute]=row.starts_at.slice(11,16).split(':').map(Number);const h=hour%12||12;const time=`${h}:${String(minute).padStart(2,'0')} ${hour>=12?'PM':'AM'}`;const remaining=remainingFor(row.id);return{...row,cat:row.category,org:row.organization,desc:row.description,price:Number(row.price),ticketLimit:Number(row.ticket_limit),remaining,availability:remaining===0?'SOLD OUT':`${remaining} PASSES LEFT`,tone:row.id,n:String(DEFAULT_EVENTS.findIndex(x=>x[0]===row.id)+1||1).padStart(2,'0'),date:new Date(Date.UTC(year,month-1,day)).toLocaleDateString('en-US',{month:'short',day:'2-digit',year:'numeric',timeZone:'UTC'}).toUpperCase(),time};};

app.get('/',async(_req,res,next)=>{try{const file=await fs.readFile(path.join(__dirname,'public','index.html'),'utf8');const initial=db.prepare("SELECT * FROM events WHERE status='open' ORDER BY starts_at").all().map(publicEvent);const bootstrap=`<script>window.CAMPUSPASS_BOOTSTRAP_EVENTS=${JSON.stringify(initial).replace(/</g,'\\u003c')};</script>`;res.type('html').send(file.replace('<!-- CAMPUSPASS_BOOTSTRAP -->',bootstrap));}catch(error){next(error);}});
app.use(express.static(path.join(__dirname,'public'),{maxAge:'1h'}));
app.use('/vendor',express.static(path.join(__dirname,'node_modules','html5-qrcode'),{maxAge:'1d'}));

async function deliverTicket(booking,token,isRejection=false) {
  if(!process.env.SMTP_HOST||!process.env.SMTP_FROM)return 'not-configured';
  try {
    const transport=nodemailer.createTransport({host:process.env.SMTP_HOST,port:Number(process.env.SMTP_PORT)||587,secure:process.env.SMTP_SECURE==='true',auth:process.env.SMTP_USER?{user:process.env.SMTP_USER,pass:process.env.SMTP_PASS}:undefined});
    const attachments=[];
    if(!isRejection){const png=await QRCode.toBuffer(token,{width:360,margin:2});attachments.push({filename:'campuspass-qr.png',content:png,cid:'campuspass-ticket'});}
    await transport.sendMail({from:process.env.SMTP_FROM,to:booking.buyer_email,subject:isRejection?`CampusPass payment could not be verified: ${booking.event_title}`:`Your CampusPass ticket: ${booking.event_title}`,text:isRejection?`Your transaction could not be verified. Contact ${process.env.SUPPORT_PHONE||'the event organizer'} with reference ${booking.transaction_id}.`:`Your payment is verified for ${booking.event_title}. Show the attached QR at the gate. Ticket holder: ${booking.buyer_name}.`,html:isRejection?`<p>Your transaction could not be verified.</p><p>Contact ${escapeHtml(process.env.SUPPORT_PHONE||'the event organizer')} with reference ${escapeHtml(booking.transaction_id)}.</p>`:`<p>Your payment is verified for <strong>${escapeHtml(booking.event_title)}</strong>.</p><p>Ticket holder: ${escapeHtml(booking.buyer_name)}</p><img src="cid:campuspass-ticket" alt="One-time entry QR code">`,attachments});
    return 'sent';
  } catch(error) { console.error('Ticket email failed:',error.message); return 'failed'; }
}
async function finalizeReview(bookingId,status,note='') {
  const row=db.prepare('SELECT * FROM bookings WHERE id=?').get(bookingId);
  const issuedToken=status==='approved'?newToken('CP'):null;
  const changed=db.prepare("UPDATE bookings SET status=?,ticket_token=?,rejection_note=? WHERE id=? AND status='pending'").run(status,issuedToken,note||null,bookingId);if(!changed.changes)throw Object.assign(new Error('This booking has already been reviewed.'),{status:409});
  const current=db.prepare('SELECT * FROM bookings WHERE id=?').get(bookingId);
  const emailStatus=await deliverTicket(current,issuedToken,status==='rejected');
  db.prepare('UPDATE bookings SET email_status=? WHERE id=?').run(emailStatus,bookingId);
  return {status,ticketToken:issuedToken,emailStatus};
}

app.get('/api/health',(_req,res)=>res.json({status:'ok'}));
app.get('/api/me',(req,res)=>res.json({user:currentUser(req)}));
app.post('/api/login',(req,res)=>{
  const email=String(req.body?.email||'').trim().toLowerCase(),password=req.body?.password;
  const ip=req.ip||req.socket.remoteAddress;const fail=loginFailures.get(ip)||{count:0,until:0};
  if(fail.until>Date.now())return res.status(429).json({error:'Too many sign-in attempts. Wait 10 minutes and try again.'});
  const user=db.prepare('SELECT * FROM users WHERE email=? AND active=1').get(email);
  if(!user||typeof password!=='string'||!verifyPassword(password,user.password_hash)){fail.count++;if(fail.count>=8){fail.count=0;fail.until=Date.now()+10*60*1000;}loginFailures.set(ip,fail);return res.status(401).json({error:'Email or password is incorrect.'});}
  loginFailures.delete(ip);const sessionToken=randomBytes(32).toString('base64url');sessions.set(sessionToken,{userId:user.id,expires:Date.now()+SESSION_TTL});
  res.setHeader('Set-Cookie',`cp_session=${encodeURIComponent(sessionToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL/1000}${process.env.NODE_ENV==='production'?'; Secure':''}`);
  res.json({user:{id:user.id,email:user.email,name:user.full_name,role:user.role}});
});
app.post('/api/logout',(req,res)=>{const cookies=Object.fromEntries((req.headers.cookie||'').split(';').map(x=>x.trim()).filter(Boolean).map(x=>{const i=x.indexOf('=');return [x.slice(0,i),(()=>{try{return decodeURIComponent(x.slice(i+1))}catch{return ''}})()]}));sessions.delete(cookies.cp_session);res.setHeader('Set-Cookie','cp_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');res.json({ok:true});});

app.get('/api/events',(req,res)=>{const category=typeof req.query.category==='string'?req.query.category.trim():'';const q=typeof req.query.q==='string'?req.query.q.trim().slice(0,100):'';const rows=db.prepare("SELECT * FROM events WHERE status='open' AND (?='' OR category=?) AND (?='' OR title LIKE '%' || ? || '%' OR organization LIKE '%' || ? || '%') ORDER BY starts_at").all(category,category,q,q,q);res.json(rows.map(publicEvent));});
app.get('/api/admin/events',requireRole('admin'),(_req,res)=>res.json(db.prepare('SELECT * FROM events ORDER BY starts_at').all().map(publicEvent)));
app.get('/api/marketing/events',requireRole('marketing'),(req,res)=>res.json(db.prepare("SELECT e.* FROM events e JOIN event_marketing a ON a.event_id=e.id WHERE a.user_id=? AND e.status='open' ORDER BY e.starts_at").all(req.user.id).map(publicEvent)));
app.get('/api/events/:id',(req,res)=>{const event=db.prepare('SELECT * FROM events WHERE id=?').get(req.params.id);if(!event||event.status!=='open')return res.status(404).json({error:'Event not found.'});res.json(publicEvent(event));});
const eventFields=['title','category','startsAt','venue','price','ticketLimit','organization','description','paymentDetails'];
function eventInput(body){const row={id:body.id,title:body.title?.trim(),category:body.category?.trim(),starts_at:body.startsAt,venue:body.venue?.trim(),price:Number(body.price),ticket_limit:Number(body.ticketLimit),organization:body.organization?.trim(),description:body.description?.trim(),payment_details:body.paymentDetails?.trim()||''};if(!text(row.title,120)||!text(row.category,60)||!text(row.starts_at,40)||Number.isNaN(Date.parse(row.starts_at))||!text(row.venue,120)||!Number.isSafeInteger(row.price)||row.price<0||!Number.isSafeInteger(row.ticket_limit)||row.ticket_limit<1||!text(row.organization,120)||!text(row.description,1200))return null;return row;}
app.post('/api/events',requireRole('admin'),(req,res)=>{const row=eventInput(req.body||{});if(!row)return res.status(400).json({error:'Complete valid event details, price and ticket limit.'});const id=text(req.body.id,50)?req.body.id.trim().toLowerCase().replace(/[^a-z0-9-]/g,'-'):randomUUID().slice(0,8);try{db.prepare('INSERT INTO events(id,title,category,starts_at,venue,price,ticket_limit,organization,description,payment_details) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,row.title,row.category,row.starts_at,row.venue,row.price,row.ticket_limit,row.organization,row.description,row.payment_details);res.status(201).json(publicEvent(db.prepare('SELECT * FROM events WHERE id=?').get(id)));}catch(error){if(String(error.message).includes('UNIQUE'))return res.status(409).json({error:'That event ID is already in use.'});throw error;}});
app.patch('/api/events/:id',requireRole('admin'),(req,res)=>{const row=eventInput(req.body||{});if(!row)return res.status(400).json({error:'Complete valid event details, price and ticket limit.'});const event=db.prepare('SELECT * FROM events WHERE id=?').get(req.params.id);if(!event)return res.status(404).json({error:'Event not found.'});const sold=db.prepare("SELECT COUNT(*) AS n FROM bookings WHERE event_id=? AND status IN ('pending','approved')").get(event.id).n;if(row.ticket_limit<sold)return res.status(409).json({error:`Ticket limit cannot be below ${sold} active bookings.`});db.prepare('UPDATE events SET title=?,category=?,starts_at=?,venue=?,price=?,ticket_limit=?,organization=?,description=?,payment_details=? WHERE id=?').run(row.title,row.category,row.starts_at,row.venue,row.price,row.ticket_limit,row.organization,row.description,row.payment_details,event.id);res.json(publicEvent(db.prepare('SELECT * FROM events WHERE id=?').get(event.id)));});
app.delete('/api/events/:id',requireRole('admin'),(req,res)=>{const n=db.prepare('SELECT COUNT(*) AS n FROM bookings WHERE event_id=?').get(req.params.id).n;if(n)return res.status(409).json({error:'Events with booking history cannot be deleted. Close the event instead.'});const result=db.prepare('DELETE FROM events WHERE id=?').run(req.params.id);if(!result.changes)return res.status(404).json({error:'Event not found.'});res.json({ok:true});});
app.patch('/api/events/:id/status',requireRole('admin'),(req,res)=>{if(!['open','closed'].includes(req.body?.status))return res.status(400).json({error:'Status must be open or closed.'});const result=db.prepare('UPDATE events SET status=? WHERE id=?').run(req.body.status,req.params.id);if(!result.changes)return res.status(404).json({error:'Event not found.'});res.json({status:req.body.status});});

app.post('/api/bookings',upload.single('proof'),async(req,res,next)=>{
  try{
    const {eventId,name,cmsId,phone,email,ticketType='Standard',transactionId}=req.body||{};const event=db.prepare("SELECT * FROM events WHERE id=? AND status='open'").get(eventId);
    if(!event||!text(name,100)||!text(cmsId,30)||!text(phone,30)||!validEmail(email)||!['Standard','Student'].includes(ticketType)||!text(transactionId,100))return res.status(400).json({error:'Enter valid event, name, CMS ID, phone, email and transaction reference.'});
    if(!req.file)return res.status(400).json({error:'Upload a payment screenshot as PNG, JPG or PDF (maximum 5 MB).'});
    const signature=req.file.buffer.subarray(0,8);const isPng=signature.equals(Buffer.from([137,80,78,71,13,10,26,10]));const isJpeg=signature[0]===255&&signature[1]===216&&signature[2]===255;const isPdf=req.file.buffer.subarray(0,5).toString()==='%PDF-';if(!isPng&&!isJpeg&&!isPdf)return res.status(400).json({error:'The uploaded file is not a valid PNG, JPG or PDF.'});
    const amount=Number(event.price);if(remainingFor(eventId)<1)return res.status(409).json({error:'This event has sold out.'});
    const accessToken=newToken('CP-ACCESS');const filename=`${randomUUID()}${isPng?'.png':isJpeg?'.jpg':'.pdf'}`;await fs.mkdir(UPLOAD_DIR,{recursive:true});await fs.writeFile(path.join(UPLOAD_DIR,filename),req.file.buffer,{mode:0o600});
    let result;try{db.exec('BEGIN IMMEDIATE');if(remainingFor(eventId)<1)throw Object.assign(new Error('This event has sold out.'),{status:409});if(db.prepare('SELECT 1 FROM bookings WHERE transaction_id=?').get(transactionId.trim()))throw Object.assign(new Error('That transaction ID has already been submitted.'),{status:409,duplicate:true});result=db.prepare(`INSERT INTO bookings(event_id,event_title,buyer_name,buyer_email,cms_id,phone,ticket_type,amount,transaction_id,proof_name,buyer_token_hash)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(eventId,event.title,name.trim(),email.trim().toLowerCase(),cmsId.trim(),phone.trim(),ticketType,amount,transactionId.trim(),filename,digest(accessToken));db.exec('COMMIT');}catch(error){try{db.exec('ROLLBACK')}catch{}await fs.unlink(path.join(UPLOAD_DIR,filename)).catch(()=>{});if(String(error.message).includes('UNIQUE'))return res.status(409).json({error:'That transaction ID has already been submitted.'});if(error.status===409)return res.status(409).json({error:error.message});throw error;}
    res.status(201).json({id:Number(result.lastInsertRowid),status:'pending',accessToken,message:'Your ticket pass will be shared with you soon.'});
  }catch(error){next(error);}
});
app.post('/api/my-tickets',(req,res)=>{const keys=Array.isArray(req.body?.accessTokens)?req.body.accessTokens.filter(x=>typeof x==='string'&&x.length<100).slice(0,30):[];if(!keys.length)return res.json([]);const hashes=keys.map(digest);const placeholders=hashes.map(()=>'?').join(',');const rows=db.prepare(`SELECT * FROM bookings WHERE buyer_token_hash IN (${placeholders}) ORDER BY id DESC`).all(...hashes);res.json(rows.map(publicBooking));});
app.get('/api/bookings',requireRole('admin'),(req,res)=>res.json(db.prepare('SELECT * FROM bookings ORDER BY id DESC').all().map(publicBooking)));
app.patch('/api/bookings/:id',requireRole('admin'),async(req,res,next)=>{try{const id=Number(req.params.id),status=req.body?.status;if(!Number.isSafeInteger(id)||id<1||!['approved','rejected'].includes(status))return res.status(400).json({error:'Provide a valid booking ID and status (approved or rejected).'});const booking=db.prepare('SELECT * FROM bookings WHERE id=?').get(id);if(!booking)return res.status(404).json({error:'Booking not found.'});if(booking.status!=='pending')return res.status(409).json({error:'Only pending bookings can be reviewed.'});const cash=booking.sale_source==='counter'&&booking.payment_method==='cash';if(status==='approved'&&!cash&&booking.bank_match!=='matched'&&!text(req.body?.overrideReason,250))return res.status(409).json({error:'The transaction does not match an imported bank record. A reason is required for manual approval.'});const out=await finalizeReview(id,status,req.body?.overrideReason||'');res.json(out);}catch(error){next(error);}});
app.get('/api/payment-proofs/:id',requireRole('admin'),async(req,res,next)=>{try{const row=db.prepare('SELECT proof_name FROM bookings WHERE id=?').get(Number(req.params.id));if(!row?.proof_name)return res.status(404).json({error:'Payment proof not found.'});res.sendFile(path.join(UPLOAD_DIR,path.basename(row.proof_name)),error=>{if(error)next(error)});}catch(error){next(error);}});

function parseCsv(buffer){const lines=buffer.toString('utf8').replace(/^\uFEFF/,'').split(/\r?\n/).filter(x=>x.trim());if(lines.length<2)throw new Error('CSV must include a header and at least one transaction.');const split=line=>{const result=[];let value='',quoted=false;for(let i=0;i<line.length;i++){const c=line[i];if(c==='"'&&line[i+1]==='"'&&quoted){value+='"';i++;}else if(c==='"')quoted=!quoted;else if(c===','&&!quoted){result.push(value.trim());value='';}else value+=c;}result.push(value.trim());return result;};const headers=split(lines[0]).map(x=>x.toLowerCase().replace(/[\s-]+/g,'_'));const txIndex=headers.findIndex(x=>['transaction_id','transactionid','reference','txn_id'].includes(x));const amountIndex=headers.findIndex(x=>['amount','paid_amount'].includes(x));const dateIndex=headers.findIndex(x=>['date','transaction_date'].includes(x));if(txIndex<0||amountIndex<0)throw new Error('CSV needs transaction_id and amount columns.');return lines.slice(1).map(line=>{const cols=split(line),amount=Number(cols[amountIndex]?.replace(/[^0-9.]/g,''));if(!text(cols[txIndex],100)||!Number.isFinite(amount)||amount<0)throw new Error('CSV contains an invalid transaction ID or amount.');return{transactionId:cols[txIndex],amount:Math.round(amount),date:dateIndex>=0?cols[dateIndex]||'':''};});}
app.post('/api/bank-records/import',requireRole('admin'),csvUpload.single('bankFile'),(req,res)=>{if(!req.file)return res.status(400).json({error:'Choose a CSV bank record to upload.'});let rows;try{rows=parseCsv(req.file.buffer)}catch(error){return res.status(400).json({error:error.message});}let matched=0,unmatched=0;db.exec('BEGIN IMMEDIATE');try{for(const row of rows){db.prepare(`INSERT INTO bank_transactions(transaction_id,amount,transaction_date) VALUES(?,?,?) ON CONFLICT(transaction_id) DO UPDATE SET amount=excluded.amount,transaction_date=excluded.transaction_date,imported_at=CURRENT_TIMESTAMP`).run(row.transactionId,row.amount,row.date);const booking=db.prepare('SELECT id,amount FROM bookings WHERE transaction_id=? AND status=\'pending\'').get(row.transactionId);if(booking){const state=booking.amount===row.amount?'matched':'mismatch';db.prepare('UPDATE bookings SET bank_match=? WHERE id=?').run(state,booking.id);if(state==='matched')matched++;else unmatched++;}}db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}res.json({imported:rows.length,matched,unmatched,message:'Records imported. Review matches before issuing passes.'});});

app.post('/api/users',requireRole('admin'),(req,res)=>{const {email,fullName,role,password,eventIds=[]}=req.body||{};if(!validEmail(email)||!text(fullName,100)||!['marketing','gate'].includes(role)||typeof password!=='string'||password.length<12)return res.status(400).json({error:'Provide a valid email, name, role, and password of at least 12 characters.'});try{const id=Number(db.prepare('INSERT INTO users(email,full_name,role,password_hash) VALUES(?,?,?,?)').run(email.trim().toLowerCase(),fullName.trim(),role,passHash(password)).lastInsertRowid);if(role==='marketing'&&Array.isArray(eventIds)){const assign=db.prepare('INSERT OR IGNORE INTO event_marketing(user_id,event_id) VALUES(?,?)');for(const eventId of eventIds)if(db.prepare('SELECT id FROM events WHERE id=?').get(eventId))assign.run(id,eventId);}res.status(201).json({id,email:email.trim().toLowerCase(),name:fullName.trim(),role});}catch(error){if(String(error.message).includes('UNIQUE'))return res.status(409).json({error:'An account with that email already exists.'});throw error;}});
app.get('/api/users',requireRole('admin'),(_req,res)=>res.json(db.prepare('SELECT id,email,full_name AS name,role,active,created_at AS createdAt FROM users ORDER BY id').all()));
app.patch('/api/users/:id/events',requireRole('admin'),(req,res)=>{const id=Number(req.params.id),ids=req.body?.eventIds;if(!Array.isArray(ids)||!db.prepare("SELECT id FROM users WHERE id=? AND role='marketing'").get(id))return res.status(400).json({error:'Choose a marketing account and a list of events.'});db.prepare('DELETE FROM event_marketing WHERE user_id=?').run(id);const insert=db.prepare('INSERT OR IGNORE INTO event_marketing(user_id,event_id) VALUES(?,?)');for(const eventId of ids)if(db.prepare('SELECT id FROM events WHERE id=?').get(eventId))insert.run(id,eventId);res.json({ok:true});});
app.patch('/api/users/:id/active',requireRole('admin'),(req,res)=>{if(typeof req.body?.active!=='boolean')return res.status(400).json({error:'Provide active true or false.'});const result=db.prepare('UPDATE users SET active=? WHERE id=? AND role IN (\'marketing\',\'gate\')').run(req.body.active?1:0,Number(req.params.id));if(!result.changes)return res.status(404).json({error:'Staff account not found.'});res.json({active:req.body.active});});
app.get('/api/admin/stats',requireRole('admin'),(_req,res)=>{const counts=db.prepare("SELECT status,COUNT(*) AS count FROM bookings GROUP BY status").all();const byStatus=Object.fromEntries(counts.map(x=>[x.status,x.count]));const scans=db.prepare('SELECT COUNT(*) AS n FROM scans').get().n;res.json({pending:byStatus.pending||0,verified:byStatus.approved||0,rejected:byStatus.rejected||0,scanned:scans,events:db.prepare("SELECT id,title,ticket_limit,(SELECT COUNT(*) FROM bookings b WHERE b.event_id=events.id AND b.status IN ('pending','approved')) AS sold FROM events WHERE status='open'").all()});});
app.post('/api/settlements',requireRole('admin'),(req,res)=>{const sellerId=Number(req.body?.sellerId),eventId=req.body?.eventId,amount=Number(req.body?.amount);if(!Number.isSafeInteger(sellerId)||!db.prepare("SELECT id FROM users WHERE id=? AND role='marketing'").get(sellerId)||!db.prepare('SELECT id FROM events WHERE id=?').get(eventId)||!Number.isSafeInteger(amount)||amount<0)return res.status(400).json({error:'Choose a seller and event, and enter a valid amount.'});const out=db.prepare('INSERT INTO settlements(seller_user_id,event_id,amount,recorded_by) VALUES(?,?,?,?)').run(sellerId,eventId,amount,req.user.id);res.status(201).json({id:Number(out.lastInsertRowid)});});
app.get('/api/marketing/summary',requireRole('marketing','admin'),(req,res)=>{const sellerId=req.user.role==='admin'?Number(req.query.sellerId)||0:req.user.id;const sales=db.prepare('SELECT * FROM bookings WHERE seller_user_id=? AND sale_source=\'counter\' ORDER BY id DESC').all(sellerId);const cashOwed=sales.filter(x=>x.payment_method==='cash').reduce((a,x)=>a+x.amount,0);const handedOver=db.prepare('SELECT COALESCE(SUM(amount),0) AS amount FROM settlements WHERE seller_user_id=?').get(sellerId).amount;res.json({sales:sales.map(publicBooking),cashOwed,handedOver,shortfall:Math.max(0,cashOwed-handedOver)});});
app.post('/api/counter-sales',requireRole('marketing'),async(req,res,next)=>{try{const {eventId,name,cmsId,phone,email,method,transactionId}=req.body||{};const event=db.prepare("SELECT * FROM events WHERE id=? AND status='open'").get(eventId);if(!event||!text(name,100)||!text(cmsId,30)||!text(phone,30)||!validEmail(email)||!['cash','bank-transfer'].includes(method))return res.status(400).json({error:'Enter valid event, buyer identity and payment method.'});if(!db.prepare('SELECT 1 FROM event_marketing WHERE user_id=? AND event_id=?').get(req.user.id,eventId))return res.status(403).json({error:'Your account is not assigned to this event.'});if(method==='bank-transfer'&&!text(transactionId,100))return res.status(400).json({error:'Enter the bank transaction ID.'});const token=method==='cash'?newToken('CP'):null;let result;db.exec('BEGIN IMMEDIATE');try{if(remainingFor(eventId)<1)throw Object.assign(new Error('This event has sold out.'),{status:409});if(method==='bank-transfer'&&db.prepare('SELECT 1 FROM bookings WHERE transaction_id=?').get(transactionId.trim()))throw Object.assign(new Error('That transaction ID has already been used.'),{status:409});result=db.prepare(`INSERT INTO bookings(event_id,event_title,buyer_name,buyer_email,cms_id,phone,ticket_type,amount,transaction_id,status,ticket_token,sale_source,payment_method,seller_user_id)
  VALUES(?,?,?,?,? ,?,'Counter',?,?,?,?,'counter',?,?)`).run(eventId,event.title,name.trim(),email.trim().toLowerCase(),cmsId.trim(),phone.trim(),event.price,method==='cash'?`CASH-${randomBytes(12).toString('hex').toUpperCase()}`:transactionId.trim(),method==='cash'?'approved':'pending',token,method,req.user.id);db.exec('COMMIT');}catch(error){try{db.exec('ROLLBACK')}catch{}throw error;}const booking=db.prepare('SELECT * FROM bookings WHERE id=?').get(result.lastInsertRowid);const emailStatus=method==='cash'?await deliverTicket(booking,token,false):'not-configured';db.prepare('UPDATE bookings SET email_status=? WHERE id=?').run(emailStatus,result.lastInsertRowid);res.status(201).json({id:Number(result.lastInsertRowid),status:booking.status,ticketToken:token,emailStatus});}catch(error){if(error.status===409)return res.status(409).json({error:error.message});if(String(error.message).includes('UNIQUE'))return res.status(409).json({error:'That transaction ID has already been used.'});next(error);}});

app.post('/api/scan',requireRole('gate','admin'),(req,res)=>{const ticketToken=typeof req.body?.token==='string'?req.body.token.trim():'';if(!text(ticketToken,100))return res.status(400).json({state:'invalid',message:'Enter a valid ticket token.'});const booking=db.prepare("SELECT * FROM bookings WHERE ticket_token=? AND status='approved'").get(ticketToken);if(!booking)return res.status(404).json({state:'invalid',message:'Ticket not found or not verified.'});try{db.exec('BEGIN IMMEDIATE');if(db.prepare('SELECT 1 FROM scans WHERE ticket_token=?').get(ticketToken)){db.exec('ROLLBACK');return res.status(409).json({state:'duplicate',message:'This pass has already been scanned.'});}db.prepare('INSERT INTO scans(ticket_token,scanned_by) VALUES(?,?)').run(ticketToken,req.user.id);db.exec('COMMIT');}catch(error){try{db.exec('ROLLBACK')}catch{}if(String(error.message).includes('UNIQUE'))return res.status(409).json({state:'duplicate',message:'This pass has already been scanned.'});throw error;}res.json({state:'valid',message:'Valid pass. Compare the photo ID before entry.',name:booking.buyer_name,cmsId:booking.cms_id,event:booking.event_title});});
app.get('/api/tickets/:token/qr',async(req,res,next)=>{try{const booking=db.prepare("SELECT ticket_token FROM bookings WHERE ticket_token=? AND status='approved'").get(req.params.token);if(!booking)return res.status(404).json({error:'Verified ticket not found.'});res.type('png').send(await QRCode.toBuffer(booking.ticket_token,{width:320,margin:2,errorCorrectionLevel:'M'}));}catch(error){next(error);}});
app.post('/api/users/:id/revoke-cash-tickets',requireRole('admin'),(req,res)=>{const sellerId=Number(req.params.id),eventId=req.body?.eventId;if(!db.prepare("SELECT id FROM users WHERE id=? AND role='marketing'").get(sellerId))return res.status(404).json({error:'Marketing account not found.'});const owed=db.prepare("SELECT COALESCE(SUM(amount),0) AS amount FROM bookings WHERE seller_user_id=? AND event_id=? AND payment_method='cash'").get(sellerId,eventId).amount;const handed=db.prepare('SELECT COALESCE(SUM(amount),0) AS amount FROM settlements WHERE seller_user_id=? AND event_id=?').get(sellerId,eventId).amount;if(owed<=handed)return res.status(409).json({error:'This seller has no outstanding cash balance for that event.'});const result=db.prepare("UPDATE bookings SET status='rejected',ticket_token=NULL,rejection_note='Revoked: seller cash settlement is outstanding' WHERE seller_user_id=? AND event_id=? AND payment_method='cash' AND status='approved' AND NOT EXISTS (SELECT 1 FROM scans WHERE scans.ticket_token=bookings.ticket_token)").run(sellerId,eventId);if(!result.changes)return res.status(409).json({error:'No unscanned cash tickets are available to revoke. The outstanding balance remains recorded.'});res.json({revoked:result.changes,shortfall:owed-handed});});

app.use((error,_req,res,_next)=>{console.error(error);const rawStatus=error.status||error.statusCode||500;const status=[400,401,403,404,409,413,429].includes(rawStatus)?rawStatus:500;const message=status===413?'Uploaded file exceeds the 5 MB limit.':status===400?'The request body must contain valid data.':status===409?'The record changed or is no longer available.':'The request could not be completed. Please try again.';res.status(status).json({error:message});});
app.listen(PORT,()=>console.log(`CampusPass running at http://localhost:${PORT}`));
