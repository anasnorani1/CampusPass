const { randomBytes, scryptSync } = require('node:crypto');
const db = require('../lib/database');

async function main() {
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const fullName = String(process.env.ADMIN_NAME || '').trim();
  const password = process.env.ADMIN_PASSWORD || '';
  if (!email || !fullName || password.length < 12) {
    throw new Error('Set ADMIN_EMAIL, ADMIN_NAME, and ADMIN_PASSWORD (at least 12 characters).');
  }
  await db.ready;
  if (await db.one("SELECT id FROM users WHERE role='admin' LIMIT 1")) {
    throw new Error('An admin account already exists; use the app to manage staff.');
  }
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  await db.run("INSERT INTO users(email,full_name,role,password_hash) VALUES(?,?,'admin',?)", [email, fullName, passwordHash]);
  console.log(`Created the initial admin account for ${email}.`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => db.close());
