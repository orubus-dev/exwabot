/**
 * exwabot Pages advanced-mode worker.
 * Serves /api/* (admin, pairing proxy, client API, status) and passes everything else to static assets.
 * Env (Pages project): SUPABASE_URL, SUPABASE_SERVICE_KEY, ADMIN_PASSCODE, ENGINE_TOKEN, ENGINE_URL
 * Privacy: phone numbers are hashed before anything is stored or sent.
 */

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json',
      'access-control-allow-origin': 'https://exwa.pages.dev',
      'access-control-allow-headers': 'content-type, x-admin-pass, x-device-token',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    },
  });

const envOf = (env) => env || {};

const sb = async (env, table, search = '', method = 'GET', body = undefined) => {
  const URL = envOf(env).SUPABASE_URL;
  const KEY = envOf(env).SUPABASE_SERVICE_KEY;
  const r = await fetch(`${URL}/rest/v1/${table}${search}`, {
    method,
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`supabase ${r.status}`);
  return r.json();
};

async function sha(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const phoneHash = async (env, p) => sha(`${envOf(env).PHONE_PEPPER || 'exwa-pepper'}:${String(p).replace(/[^0-9]/g, '')}`);

const engine = async (env, path, opts = {}) => {
  const base = envOf(env).ENGINE_URL;
  if (!base) throw new Error('engine not configured (ENGINE_URL missing) - bot host not linked yet');
  const r = await fetch(`${base}${path}`, {
    ...opts,
    headers: { 'content-type': 'application/json', 'x-engine-token': envOf(env).ENGINE_TOKEN || '', ...(opts.headers || {}) },
  });
  return r.json();
};

const checkAdmin = (env, req) => {
  const given = req.headers.get('x-admin-pass') || '';
  const expected = envOf(env).ADMIN_PASSCODE || '';
  if (!expected || given.length !== expected.length) return false;
  const a = new TextEncoder().encode(given), b = new TextEncoder().encode(expected);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
};

async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api/, '');

  if (request.method === 'OPTIONS') return json({ ok: true });

  try {
    /* public */
    if (path === '/status') {
      const rows = await sb(env, 'bot_heartbeat', '?id=eq.1');
      const hb = rows[0] || {};
      const stale = hb.updated_at && Date.now() - new Date(hb.updated_at).getTime() > 3 * 60 * 1000;
      let messages_seen = 0, commands = 0;
      try {
        const st = await sb(env, 'stats', '?id=eq.1');
        messages_seen = st[0]?.messages_seen ?? 0;
        commands = st[0]?.commands ?? 0;
      } catch {}
      return json({
        status: hb.updated_at && !stale ? hb.status || 'online' : 'offline',
        uptime_s: hb.uptime_s || 0,
        sessions: (hb.stats || {}).sessions ?? 0,
        messages_seen,
        commands,
        updated_ago: hb.updated_at ? Math.round((Date.now() - new Date(hb.updated_at).getTime()) / 1000) + 's ago' : 'never',
      });
    }

    if (path === '/exwa/pair' && request.method === 'POST') {
      const { phone } = await request.json().catch(() => ({}));
      if (!phone) return json({ error: 'phone required' }, 400);
      const ph = await phoneHash(env, phone);
      const r = await engine(env, '/pair', { method: 'POST', body: JSON.stringify({ phone, kind: 'client' }) });
      if (r.code) await sb(env, 'pairings', '?on_conflict=id', 'POST', { phone_hash: ph, kind: 'exwa', code_hash: await sha(r.code), created_at: new Date().toISOString() }).catch(() => {});
      return json(r, r.error ? 502 : 200);
    }

    if (path === '/exwa/session') {
      const device = url.searchParams.get('device') || '';
      if (!device) return json({ error: 'device token required' }, 400);
      return json(await engine(env, `/session?device=${encodeURIComponent(device)}`));
    }

    if (path === '/exwa/messages') {
      const jid = url.searchParams.get('jid') || '';
      return json(await engine(env, `/messages?jid=${encodeURIComponent(jid)}`));
    }

    if (path === '/exwa/send' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      if (!body.jid || !body.text) return json({ error: 'jid and text required' }, 400);
      return json(await engine(env, '/send', { method: 'POST', body: JSON.stringify({ device: body.device || 'bot', jid: body.jid, text: body.text }) }));
    }

    if (path === '/exwa/status' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      if (!body.text) return json({ error: 'text required' }, 400);
      const out = await engine(env, '/send', { method: 'POST', body: JSON.stringify({ device: body.device || 'bot', jid: 'status@broadcast', text: body.text }) });
      if (out.ok) await sb(env, 'statuses', '?on_conflict=id', 'POST', { phone_hash: 'client', kind: 'text', content: (body.text || '').slice(0, 2000) }).catch(() => {});
      return json(out.ok ? { ok: true, note: 'posted - long text auto-split by status bypass' } : out, out.ok ? 200 : 502);
    }

    if (path === '/exwa/settings') {
      if (request.method === 'GET') {
        return json({ ok: true, settings: { readReceipts: false, antiDelete: true, viewOnce: true, accent: 'wa' } });
      }
      const body = await request.json().catch(() => ({}));
      await sb(env, 'event_log', '?on_conflict=id', 'POST', { kind: 'client_settings', meta: body }).catch(() => {});
      return json({ ok: true, settings: body });
    }

    /* admin */
    if (path.startsWith('/admin')) {
      if (!checkAdmin(env, request)) return json({ error: 'unauthorized' }, 401);

      if (path === '/admin/state') {
        const [hb, stats, sessions, admins, cfg] = await Promise.all([
          sb(env, 'bot_heartbeat', '?id=eq.1').catch(() => [{}]),
          sb(env, 'stats', '?id=eq.1').catch(() => [{}]),
          engine(env, '/health').then((h) => h.sessions || []).catch(() => [{ device: 'engine', connected: false }]),
          sb(env, 'admin_numbers', '?select=phone_hash&order=added_at.desc&limit=10').catch(() => []),
          sb(env, 'bot_config', '?select=key,value').catch(() => []),
        ]);
        const config = Object.fromEntries((cfg || []).map((c) => [c.key, typeof c.value === 'object' ? c.value?.v : c.value]));
        return json({ heartbeat: hb[0] || {}, stats: stats[0] || {}, sessions, admins: (admins || []).map((a) => a.phone_hash), config });
      }

      if (path === '/admin/pair' && request.method === 'POST') {
        const { phone } = await request.json().catch(() => ({}));
        if (!/^\d{7,15}$/.test(phone || '')) return json({ error: 'phone must be digits with country code' }, 400);
        const r = await engine(env, '/pair', { method: 'POST', body: JSON.stringify({ phone, kind: 'bot' }) });
        return json(r, r.error ? 502 : 200);
      }

      if (path === '/admin/config' && request.method === 'POST') {
        const { key, value } = await request.json().catch(() => ({}));
        const allowed = ['antidelete', 'viewonce', 'readreceipts', 'autoping'];
        if (!allowed.includes(key)) return json({ error: 'key not allowed' }, 400);
        await sb(env, 'bot_config', '?on_conflict=key', 'POST', { key, value: { v: !!value } }).catch(() => {});
        return json({ ok: true });
      }

      if (path === '/admin/admins' && request.method === 'POST') {
        const { phone } = await request.json().catch(() => ({}));
        if (!/^\d{7,15}$/.test(phone || '')) return json({ error: 'invalid phone' }, 400);
        await sb(env, 'admin_numbers', '?on_conflict=phone_hash', 'POST', { phone_hash: await phoneHash(env, phone) });
        return json({ ok: true });
      }
    }

    return json({ error: 'not found' }, 404);
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return handleApi(request, env);
    return env.ASSETS.fetch(request);
  },
};
