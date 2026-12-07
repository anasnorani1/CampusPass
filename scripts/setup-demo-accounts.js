const { randomBytes, scryptSync } = require('node:crypto');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const db = new DatabaseSync(process.env.CAMPUSPASS_DB_PATH || path.join(__dirname, '..', 'campuspass.sqlite'));
db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL, starts_at TEXT NOT NULL,
    venue TEXT NOT NULL, price INTEGER NOT NULL, ticket_limit INTEGER NOT NULL,
    organization TEXT NOT NULL, description TEXT NOT NULL, payment_details TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, full_name TEXT NOT NULL,
    role TEXT NOT NULL, password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS event_marketing (
    user_id INTEGER NOT NULL REFERENCES users(id), event_id TEXT NOT NULL REFERENCES events(id),
    PRIMARY KEY(user_id,event_id)
  );
`);
const seedEvent=db.prepare(`INSERT OR IGNORE INTO events(id,title,category,starts_at,venue,price,ticket_limit,organization,description)
  VALUES(?,?,?,?,?,?,?,?,?)`);
[
  ['rang','RANG-E-RAQS','Music','2026-12-12T18:30','Jinnah Auditorium',850,300,'NUST Dramatics Club','An evening of live performance and music.'],
  ['mehfil','MEHFIL — E — SUKOON','Qawwali','2026-12-19T19:00','Parade Ground',1200,500,'Music Society NUST','A night of qawwali beneath the Islamabad sky.'],
  ['makers','MAKE / BREAK','Workshops','2027-01-09T10:00','SADA Studios',400,120,'Design Society','A full-day hands-on workshop for curious minds.'],
  ['cup','CAMPUS CUP 27','Sports','2027-01-16T16:00','H-12 Sports Complex',300,800,'Sports Directorate','One campus. Eight teams. One trophy.']
].forEach(row=>seedEvent.run(...row));
const accounts = [
  { email: 'admin@campuspass.local', name: 'CampusPass Admin', role: 'admin' },
  { email: 'marketing@campuspass.local', name: 'Demo Marketing Member', role: 'marketing' },
  { email: 'gate@campuspass.local', name: 'Demo Gate Staff', role: 'gate' }
];
const hash = password => { const salt=randomBytes(16);return `${salt.toString('hex')}:${scryptSync(password,salt,64).toString('hex')}`; };
for (const account of accounts) {
  if (db.prepare('SELECT id FROM users WHERE email=?').get(account.email)) {
    console.log(`${account.email}: already exists; left unchanged`);
    continue;
  }
  const password=randomBytes(18).toString('base64url');
  const id=Number(db.prepare('INSERT INTO users(email,full_name,role,password_hash) VALUES(?,?,?,?)').run(account.email,account.name,account.role,hash(password)).lastInsertRowid);
  if(account.role==='marketing') {
    const assignments=db.prepare('INSERT OR IGNORE INTO event_marketing(user_id,event_id) VALUES(?,?)');
    for(const event of db.prepare('SELECT id FROM events WHERE status=\'open\'').all())assignments.run(id,event.id);
  }
  console.log(`${account.email} (${account.role})\n  one-time password: ${password}`);
}
db.close();
