/** exwabot engine: Baileys sessions, pairing codes, anti-delete, heartbeats, internal HTTP API. */
import http from 'node:http';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import { getAuthState, hydrate, flushAll, drop } from './authstate.js';
import { handleMessage } from './router.js';
import { phoneHash, sha } from './crypto.js';
import { heartbeat, getConfig, setConfig, db } from './db.js';

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });
const BOOT = Date.now();
const sockets = new Map(); // device -> sock
const pairingWaiters = new Map(); // device -> resolve(code)
const msgCache = new Map(); // jid -> [{key, message, ts}]

function cacheAdd(jid, msg) {
  const arr = msgCache.get(jid) || [];
  arr.push({ key: msg.key, message: msg.message, ts: Date.now() });
  if (arr.length > 200) arr.shift();
  msgCache.set(jid, arr);
}

function cacheFind(key) {
  const arr = msgCache.get(key.remoteJid) || [];
  return arr.find((m) => m.key.id === key.id && m.key.participant === key.participant);
}

async function handleRevoke(sock, update, device) {
  const enabled = await getConfig('antidelete', true);
  if (!enabled) return;
  const stub = update.messageStubType ?? update.message?.protocolMessage?.type;
  const isRevoke = stub === 1 || stub === 0 || update.message?.protocolMessage?.type === 0;
  if (!isRevoke) return;
  const key = update.key || update.message?.protocolMessage?.key;
  if (!key) return;
  const orig = cacheFind(key);
  const chat = key.remoteJid;
  const sender = key.participant || key.remoteJid;
  const senderHash = phoneHash(sender);
  let preview = 'media message';
  if (orig?.message) {
    const m = orig.message;
    preview =
      m.conversation ||
      m.extendedTextMessage?.text ||
      m.imageMessage?.caption ||
      m.videoMessage?.caption ||
      (m.imageMessage ? '[image]' : m.videoMessage ? '[video]' : m.audioMessage ? '[audio]' : m.documentMessage ? '[document]' : 'media message');
  }
  await db.insert('deleted_messages', { chat_hash: sha(chat), sender_hash: senderHash, preview: String(preview).slice(0, 500) }).catch(() => {});
  const text = `*Anti-delete*\n@${String(sender).split('@')[0]} deleted:\n"${preview}"`;
  const admins = await db.select('admin_numbers', {}, 10).catch(() => []);
  // notify in the chat itself (group) or to the bot owner chat (dm)
  await sock.sendMessage(chat, { text, mentions: [sender] }).catch(() => {});
  for (const a of admins.slice(0, 3)) {
    // admins are hashed; skip DM notify in v0.1.0 (chat-level notify covers it)
    void a;
  }
}

export async function startSession(device, { pairingPhone = null, onPairingCode = null } = {}) {
  if (sockets.has(device)) {
    const existing = sockets.get(device);
    if (existing.user?.id) return { already: true };
  }
  await hydrate(device);
  const { state, saveCreds } = getAuthState(device);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: false,
    auth: state,
    logger,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    getMessage: async () => undefined,
  });
  sockets.set(device, sock);

  let pairingRequested = false;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr && pairingPhone && !pairingRequested && !state.creds?.registered) {
      pairingRequested = true;
      try {
        await new Promise((r) => setTimeout(r, 1200));
        const code = await sock.requestPairingCode(pairingPhone);
        const pretty = code?.toUpperCase().match(/.{1,4}/g)?.join('-') || code;
        if (onPairingCode) onPairingCode(pretty);
        const w = pairingWaiters.get(device);
        if (w) {
          clearTimeout(w.t);
          w.resolve(pretty);
          pairingWaiters.delete(device);
        }
        await db.insert('pairings', { phone_hash: phoneHash(pairingPhone), kind: device, code_hash: sha(code || ''), consumed: false }).catch(() => {});
      } catch (e) {
        console.error(`[engine] pairing failed for ${device}:`, e.message);
        const w = pairingWaiters.get(device);
        if (w) {
          clearTimeout(w.t);
          w.reject(e);
          pairingWaiters.delete(device);
        }
      }
    }
    if (connection === 'open') {
      console.log(`[engine] ${device} connected as +${sock.user?.id?.split(':')[0]}`);
      if (device === 'bot') {
        await setConfig('bot_number_hash', phoneHash(sock.user?.id?.split(':')[0] || '')).catch(() => {});
      }
    }
    if (connection === 'close') {
      const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const relog = code === DisconnectReason.loggedOut;
      console.log(`[engine] ${device} closed (${code}) relog=${relog}`);
      sockets.delete(device);
      if (relog) {
        await drop(device);
      } else {
        setTimeout(() => startSession(device).catch(() => {}), 5000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;
    for (const msg of messages) {
      try {
        await handleMessage(sock, device, msg, { add: cacheAdd });
      } catch (e) {
        console.error('[engine] handler:', e.message);
      }
    }
  });

  sock.ev.on('messages.update', (updates) => {
    for (const u of updates) handleRevoke(sock, u, device).catch(() => {});
  });

  // privacy: no blue ticks unless user enables them (per chat, handled in router context)
  return { sock };
}

export async function sessionStatus() {
  const out = [];
  for (const [device, sock] of sockets) {
    out.push({ device, connected: !!sock.user?.id, user: sock.user?.id?.split(':')[0] || null });
  }
  return out;
}

export async function requestPairingCode(phone, kind = 'bot') {
  const digits = String(phone).replace(/[^0-9]/g, '');
  if (digits.length < 7) throw new Error('invalid phone number (E.164 expected, digits only)');
  const device = kind === 'bot' ? 'bot' : `exwa:${phoneHash(digits).slice(0, 24)}`;
  if (sockets.get(device)?.user?.id) throw new Error('this number is already linked - unlink in WhatsApp first to re-link');

  const codePromise = new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      pairingWaiters.delete(device);
      reject(new Error('pairing code timed out - try again'));
    }, 30000);
    pairingWaiters.set(device, { resolve, reject, t });
  });

  await startSession(device, { pairingPhone: digits });
  const code = await codePromise;
  return { code, device, expiresIn: 60 };
}

/* ---------- Internal HTTP API (called by Cloudflare Pages functions with ENGINE_TOKEN) ---------- */
export function startHttpServer(port = 8787) {
  const TOKEN = process.env.ENGINE_TOKEN || '';
  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify(obj));
    };
    if (!TOKEN || (req.headers['x-engine-token'] || '') !== TOKEN) return send(401, { error: 'unauthorized' });
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    let body = {};
    if (req.method === 'POST') {
      let raw = '';
      for await (const c of req) raw += c;
      try {
        body = JSON.parse(raw || '{}');
      } catch {}
    }
    try {
      if (path === '/health') {
        return send(200, {
          ok: true,
          uptime: Math.floor((Date.now() - BOOT) / 1000),
          sessions: await sessionStatus(),
          memory: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
        });
      }
      if (path === '/pair' && req.method === 'POST') {
        const { phone, kind } = body;
        const r = await requestPairingCode(phone, kind || 'bot');
        return send(200, { ok: true, ...r });
      }
      if (path === '/session' && req.method === 'GET') {
        const device = url.searchParams.get('device') || '';
        const sock = sockets.get(device);
        return send(200, { ok: true, connected: !!sock?.user?.id });
      }
      if (path === '/send' && req.method === 'POST') {
        const sock = sockets.get(body.device || 'bot');
        if (!sock?.user?.id) return send(503, { error: 'session offline' });
        await sock.sendMessage(body.jid, body.text ? { text: body.text } : body.content);
        return send(200, { ok: true });
      }
      if (path === '/messages' && req.method === 'GET') {
        const jid = url.searchParams.get('jid') || '';
        const arr = msgCache.get(jid) || [];
        return send(200, { ok: true, messages: arr.slice(-50).map((m) => ({ key: m.key.id, from: m.key.fromMe, text: m.message?.conversation || m.message?.extendedTextMessage?.text || (m.message?.imageMessage ? '[image]' : m.message?.videoMessage ? '[video]' : ''), ts: m.ts })) });
      }
      if (path === '/heartbeat' && req.method === 'POST') {
        await heartbeat(body.status || 'online', Math.floor((Date.now() - BOOT) / 1000), body.stats || {});
        return send(200, { ok: true });
      }
      return send(404, { error: 'not found' });
    } catch (e) {
      return send(500, { error: e.message });
    }
  });
  server.listen(port, () => console.log(`[engine] http api on :${port}`));
  return server;
}

/* ---------- Auto pinger + heartbeat loop ---------- */
export function startLoops() {
  const beat = async () => {
    try {
      await heartbeat('online', Math.floor((Date.now() - BOOT) / 1000), {
        sessions: (await sessionStatus()).filter((s) => s.connected).length,
        heap_mb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      });
    } catch {}
  };
  beat();
  setInterval(beat, 60_000).unref?.();

  // auto pinger: optional periodic presence pulse to keep connection hot
  setInterval(async () => {
    try {
      const on = await getConfig('autoping', true);
      if (!on) return;
      for (const [device, sock] of sockets) {
        if (sock.user?.id) {
          await sock.sendPresenceUpdate('available').catch(() => {});
        }
      }
    } catch {}
  }, 4 * 60_000).unref?.();
}

export async function graceful() {
  await flushAll();
  for (const [, sock] of sockets) sock.end?.(undefined);
  process.exit(0);
}

export { downloadMediaMessage };
