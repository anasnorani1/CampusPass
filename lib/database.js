const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Pool } = require('pg');

const isPostgres = Boolean(process.env.DATABASE_URL);
const sqlite = isPostgres ? null : new DatabaseSync(process.env.CAMPUSPASS_DB_PATH || path.join(__dirname, '..', 'campuspass.sqlite'));
const pool = isPostgres ? new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.PG_POOL_MAX) || 1,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 5000,
  allowExitOnIdle: true,
  ssl: process.env.DATABASE_URL.includes('sslmode=disable') ? false : { rejectUnauthorized: false }
}) : null;

const postgresSchema = `
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL,
    starts_at TEXT NOT NULL, venue TEXT NOT NULL, price INTEGER NOT NULL CHECK(price >= 0),
    ticket_limit INTEGER NOT NULL CHECK(ticket_limit > 0), organization TEXT NOT NULL,
    description TEXT NOT NULL, payment_details TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS users (
    id BIGSERIAL PRIMARY KEY, email TEXT NOT NULL UNIQUE,
    full_name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','marketing','gate')),
    password_hash TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
  CREATE TABLE IF NOT EXISTS buyer_accounts (
    id BIGSERIAL PRIMARY KEY, email TEXT NOT NULL UNIQUE, full_name TEXT NOT NULL,
    cms_id TEXT NOT NULL, phone TEXT NOT NULL, password_hash TEXT NOT NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS buyer_sessions (
    token_hash TEXT PRIMARY KEY, buyer_id BIGINT NOT NULL REFERENCES buyer_accounts(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL
  );
  CREATE INDEX IF NOT EXISTS buyer_sessions_expiry_idx ON buyer_sessions(expires_at);
  CREATE TABLE IF NOT EXISTS event_marketing (
    user_id BIGINT NOT NULL REFERENCES users(id), event_id TEXT NOT NULL REFERENCES events(id),
    PRIMARY KEY(user_id,event_id)
  );
  CREATE TABLE IF NOT EXISTS bookings (
    id BIGSERIAL PRIMARY KEY,
    event_id TEXT NOT NULL REFERENCES events(id), event_title TEXT NOT NULL,
    buyer_name TEXT NOT NULL, buyer_email TEXT NOT NULL,
    cms_id TEXT, phone TEXT,
    ticket_type TEXT NOT NULL DEFAULT 'Standard', amount INTEGER NOT NULL CHECK(amount >= 0),
    transaction_id TEXT NOT NULL UNIQUE, proof_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
    ticket_token TEXT UNIQUE, buyer_token_hash TEXT,
    buyer_account_id BIGINT REFERENCES buyer_accounts(id) ON DELETE SET NULL,
    sale_source TEXT NOT NULL DEFAULT 'online', payment_method TEXT NOT NULL DEFAULT 'bank-transfer',
    seller_user_id BIGINT REFERENCES users(id), bank_match TEXT NOT NULL DEFAULT 'unmatched',
    email_status TEXT NOT NULL DEFAULT 'not-configured', rejection_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS card_payments (
    tracker_token TEXT PRIMARY KEY, booking_id BIGINT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    amount_minor BIGINT NOT NULL CHECK(amount_minor >= 0), currency TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','failed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS bank_transactions (
    id BIGSERIAL PRIMARY KEY, transaction_id TEXT NOT NULL UNIQUE,
    amount INTEGER NOT NULL, transaction_date TEXT NOT NULL DEFAULT '',
    imported_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS scans (
    id BIGSERIAL PRIMARY KEY, ticket_token TEXT NOT NULL UNIQUE,
    scanned_by BIGINT REFERENCES users(id), scanned_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS settlements (
    id BIGSERIAL PRIMARY KEY, seller_user_id BIGINT NOT NULL REFERENCES users(id),
    event_id TEXT NOT NULL REFERENCES events(id), amount INTEGER NOT NULL CHECK(amount >= 0),
    recorded_by BIGINT NOT NULL REFERENCES users(id), recorded_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS bookings_status_idx ON bookings(status,event_id);
  CREATE INDEX IF NOT EXISTS bookings_buyer_token_idx ON bookings(buyer_token_hash);
  CREATE INDEX IF NOT EXISTS bookings_buyer_account_idx ON bookings(buyer_account_id);
`;

const sqliteSchema = `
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
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
  CREATE TABLE IF NOT EXISTS buyer_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, full_name TEXT NOT NULL,
    cms_id TEXT NOT NULL, phone TEXT NOT NULL, password_hash TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS buyer_sessions (
    token_hash TEXT PRIMARY KEY, buyer_id INTEGER NOT NULL REFERENCES buyer_accounts(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS buyer_sessions_expiry_idx ON buyer_sessions(expires_at);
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
    transaction_id TEXT NOT NULL UNIQUE, proof_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
    ticket_token TEXT UNIQUE, buyer_token_hash TEXT,
    buyer_account_id INTEGER REFERENCES buyer_accounts(id) ON DELETE SET NULL,
    sale_source TEXT NOT NULL DEFAULT 'online', payment_method TEXT NOT NULL DEFAULT 'bank-transfer',
    seller_user_id INTEGER REFERENCES users(id), bank_match TEXT NOT NULL DEFAULT 'unmatched',
    email_status TEXT NOT NULL DEFAULT 'not-configured', rejection_note TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS card_payments (
    tracker_token TEXT PRIMARY KEY, booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    amount_minor INTEGER NOT NULL CHECK(amount_minor >= 0), currency TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','failed')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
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
  CREATE INDEX IF NOT EXISTS bookings_status_idx ON bookings(status,event_id);
  CREATE INDEX IF NOT EXISTS bookings_buyer_token_idx ON bookings(buyer_token_hash);
  CREATE INDEX IF NOT EXISTS bookings_buyer_account_idx ON bookings(buyer_account_id);
`;

function sqliteQuery(sql, params = []) {
  const statement = sqlite.prepare(sql);
  if (/\bRETURNING\b/i.test(sql)) {
    const rows = statement.all(...params);
    return { rows, rowCount: rows.length };
  }
  const result = statement.run(...params);
  return { rows: [], rowCount: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
}

function postgresQueryable(connection) {
  const bind = sql => {
    let index = 0;
    return sql.replace(/\?/g, () => `$${++index}`);
  };
  return {
    async one(sql, params = []) {
      const result = await connection.query(bind(sql), params);
      return result.rows[0] || null;
    },
    async many(sql, params = []) {
      const result = await connection.query(bind(sql), params);
      return result.rows;
    },
    async run(sql, params = []) {
      const result = await connection.query(bind(sql), params);
      return { changes: result.rowCount, lastInsertRowid: result.rows[0]?.id };
    },
    async exec(sql) { return connection.query(sql); }
  };
}

const db = isPostgres ? postgresQueryable(pool) : {
  async one(sql, params = []) { return sqlite.prepare(sql).get(...params) || null; },
  async many(sql, params = []) { return sqlite.prepare(sql).all(...params); },
  async run(sql, params = []) {
    const result = sqliteQuery(sql, params);
    return { changes: result.rowCount, lastInsertRowid: result.rows[0]?.id ?? result.lastInsertRowid };
  },
  async exec(sql) { return sqlite.exec(sql); }
};

db.isPostgres = isPostgres;
db.lockClause = isPostgres ? ' FOR UPDATE' : '';
db.transaction = async work => {
  if (isPostgres) {
    const client = await pool.connect();
    const tx = postgresQueryable(client);
    try {
      await client.query('BEGIN');
      const result = await work(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    const result = await work(db);
    sqlite.exec('COMMIT');
    return result;
  } catch (error) {
    sqlite.exec('ROLLBACK');
    throw error;
  }
};

db.ready = (async () => {
  if (isPostgres) {
    await pool.query('SELECT 1');
    await pool.query(postgresSchema);
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS buyer_account_id BIGINT REFERENCES buyer_accounts(id) ON DELETE SET NULL');
    await pool.query('CREATE INDEX IF NOT EXISTS bookings_buyer_account_idx ON bookings(buyer_account_id)');
  } else {
    sqlite.exec('PRAGMA journal_mode = WAL');
    sqlite.exec(sqliteSchema);
    const addColumn = (name, definition) => {
      const columns = new Set(sqlite.prepare('PRAGMA table_info(bookings)').all().map(row => row.name));
      if (!columns.has(name)) sqlite.exec(`ALTER TABLE bookings ADD COLUMN ${name} ${definition}`);
    };
    for (const [name, definition] of [
      ['cms_id','TEXT'],['phone','TEXT'],['buyer_token_hash','TEXT'],['buyer_account_id','INTEGER REFERENCES buyer_accounts(id) ON DELETE SET NULL'],['sale_source',"TEXT NOT NULL DEFAULT 'online'"],
      ['payment_method',"TEXT NOT NULL DEFAULT 'bank-transfer'"],['seller_user_id','INTEGER REFERENCES users(id)'],
      ['bank_match',"TEXT NOT NULL DEFAULT 'unmatched'"],['email_status',"TEXT NOT NULL DEFAULT 'not-configured'"],['rejection_note','TEXT']
    ]) addColumn(name, definition);
    sqlite.exec('CREATE INDEX IF NOT EXISTS bookings_buyer_account_idx ON bookings(buyer_account_id)');
    const scanColumns = new Set(sqlite.prepare('PRAGMA table_info(scans)').all().map(row => row.name));
    if (!scanColumns.has('scanned_by')) sqlite.exec('ALTER TABLE scans ADD COLUMN scanned_by INTEGER REFERENCES users(id)');
    try { sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS scans_ticket_token_unique ON scans(ticket_token)'); } catch (error) { if (!String(error.message).includes('UNIQUE')) throw error; }
    try { sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS bookings_transaction_id_unique ON bookings(transaction_id)'); } catch (error) { if (!String(error.message).includes('UNIQUE')) throw error; }
  }
})();

db.close = async () => {
  await db.ready;
  if (pool) await pool.end();
  else sqlite.close();
};

module.exports = db;
