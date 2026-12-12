/** Minimal Supabase REST client (plain fetch, no SDK - runs anywhere). */
const URL = process.env.EXWABOT_DB_URL;
const KEY = process.env.EXWABOT_DB_SERVICE;

async function sb(path, opts = {}, method = 'GET') {
  if (!URL || !KEY) throw new Error('Supabase env missing (EXWABOT_DB_URL / EXWABOT_DB_SERVICE)');
  const r = await fetch(`${URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: KEY,
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
      Prefer: opts.prefer || 'return=representation',
      ...(opts.query ? {} : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`supabase ${r.status}: ${t.slice(0, 200)}`);
  }
  const ct = r.headers.get('content-type') || '';
  return ct.includes('json') ? r.json() : r.text();
}

const qs = (o) =>
  '?' + Object.entries(o).map(([k, v]) => `${k}=${encodeURIComponent(typeof v === 'object' ? JSON.stringify(v) : v)}`).join('&');

export const db = {
  async select(table, where = {}, limit = 1) {
    const rows = await sb(`${table}${qs(where)}${limit ? `&limit=${limit}` : ''}`);
    return rows;
  },
  async maybeOne(table, where = {}) {
    const rows = await sb(`${table}${qs(where)}&limit=1`).catch(() => []);
    return rows[0] || null;
  },
  async upsert(table, body, onConflict = 'id') {
    return sb(`${table}${qs({ on_conflict: onConflict })}`, { body, prefer: 'resolution=merge-duplicates,return=representation' }, 'POST');
  },
  async insert(table, body) {
    return sb(`${table}`, { body }, 'POST');
  },
  async update(table, where, body) {
    return sb(`${table}${qs(where)}`, { body }, 'PATCH');
  },
};

export async function getConfig(key, fallback = null) {
  const row = await db.maybeOne('bot_config', { key }).catch(() => null);
  return row ? row.value?.v ?? row.value : fallback;
}

export async function setConfig(key, value) {
  await db.upsert('bot_config', { key, value: { v: value } }, 'key').catch(() => {});
}

export async function bumpStats(field) {
  try {
    const row = await db.maybeOne('stats', { id: 1 });
    const v = (row?.[field] || 0) + 1;
    await db.update('stats', { id: 1 }, { [field]: v, updated_at: new Date().toISOString() });
  } catch {}
}

export async function heartbeat(status, uptimeS, stats) {
  try {
    await db.update('bot_heartbeat', { id: 1 }, { status, uptime_s: uptimeS, stats, updated_at: new Date().toISOString() });
  } catch {}
}

export async function isAdminPhone(phoneHash) {
  try {
    const row = await db.maybeOne('admin_numbers', { phone_hash: phoneHash });
    return !!row;
  } catch {
    return false;
  }
}

export async function isBanned(phoneHash) {
  try {
    const row = await db.maybeOne('users', { phone_hash: phoneHash });
    return !!(row && row.banned);
  } catch {
    return false;
  }
}

export async function touchUser(phoneHash, name = null, settings = null) {
  try {
    const row = await db.maybeOne('users', { phone_hash: phoneHash });
    if (!row) {
      await db.insert('users', { phone_hash: phoneHash, name: name || 'unknown', settings: settings || {} });
      return { fresh: true, settings: settings || {} };
    }
    await db.update('users', { phone_hash: phoneHash }, { last_seen: new Date().toISOString() });
    return { fresh: false, settings: row.settings || {} };
  } catch {
    return { fresh: false, settings: {} };
  }
}

export async function getUserSettings(phoneHash) {
  const row = await db.maybeOne('users', { phone_hash: phoneHash }).catch(() => null);
  return (row && row.settings) || {};
}

export async function setUserSettings(phoneHash, settings) {
  await db.upsert('users', { phone_hash: phoneHash, settings, joined_at: new Date().toISOString() }, 'phone_hash').catch(() => {});
}

export default db;
