const { randomBytes, scryptSync } = require('node:crypto');
const db = require('../lib/database');

async function main() {
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const fullName = String(process.env.ADMIN_NAME || '').trim();
  const password = process.env.ADMIN_PASSWORD || '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || /your_email|example/i.test(email) || !fullName || /your_name/i.test(fullName) || password.length < 12 || /choose_a_password|your_private_password/i.test(password)) {
    throw new Error('Set a real ADMIN_EMAIL, ADMIN_NAME, and private ADMIN_PASSWORD (at least 12 characters).');
  }
  await db.ready;
  const salt = randomBytes(16);
  const passwordHash = `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`;
  const admins = await db.many("SELECT id FROM users WHERE role='admin' ORDER BY id");
  if (admins.length) {
    if (process.env.ADMIN_RESET_EXISTING !== 'true' || admins.length !== 1) {
      throw new Error('An admin account exists. To replace the single initial admin, set ADMIN_RESET_EXISTING=true.');
    }
    await db.run("UPDATE users SET email=?,full_name=?,password_hash=?,active=TRUE WHERE id=?", [email, fullName, passwordHash, admins[0].id]);
    console.log(`Updated the initial admin account for ${email}.`);
    return;
  }
  await db.run("INSERT INTO users(email,full_name,role,password_hash) VALUES(?,?,'admin',?)", [email, fullName, passwordHash]);
  console.log(`Created the initial admin account for ${email}.`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => db.close());
