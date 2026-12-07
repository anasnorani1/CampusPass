const fs = require('node:fs/promises');
const path = require('node:path');
const { createClient } = require('@supabase/supabase-js');

const bucket = process.env.SUPABASE_STORAGE_BUCKET || 'payment-proofs';
const localDirectory = process.env.CAMPUSPASS_UPLOAD_DIR || path.join(__dirname, '..', 'private_uploads');
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const useSupabase = process.env.CAMPUSPASS_STORAGE === 'supabase' || Boolean(supabaseUrl && supabaseKey);

if (useSupabase && (!supabaseUrl || !supabaseKey)) {
  throw new Error('Supabase proof storage requires SUPABASE_URL and SUPABASE_SECRET_KEY.');
}

const supabase = useSupabase ? createClient(supabaseUrl, supabaseKey, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
}) : null;

async function save(name, buffer, contentType) {
  if (!useSupabase) {
    await fs.mkdir(localDirectory, { recursive: true });
    await fs.writeFile(path.join(localDirectory, path.basename(name)), buffer, { mode: 0o600, flag: 'wx' });
    return name;
  }
  const { error } = await supabase.storage.from(bucket).upload(name, buffer, {
    contentType,
    upsert: false
  });
  if (error) throw error;
  return name;
}

async function remove(name) {
  if (!name) return;
  if (!useSupabase) {
    await fs.unlink(path.join(localDirectory, path.basename(name))).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    return;
  }
  const { error } = await supabase.storage.from(bucket).remove([name]);
  if (error) throw error;
}

async function read(name) {
  if (!useSupabase) return fs.readFile(path.join(localDirectory, path.basename(name)));
  const { data, error } = await supabase.storage.from(bucket).download(name);
  if (error) throw error;
  return Buffer.from(await data.arrayBuffer());
}

module.exports = { save, remove, read, useSupabase, bucket };
