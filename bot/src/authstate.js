/**
 * Remote auth state for Baileys: session credentials live in Supabase, encrypted (AES-256-GCM).
 * In-memory for hot writes; flushed to the DB on saveCreds + every 20s when dirty + on shutdown.
 */
import { db } from './db.js';
import { encrypt, decrypt } from './crypto.js';

const state = new Map(); // device -> { creds, keys: Map, dirty, flushTimer }

async function loadBlob(device) {
  const row = await db.maybeOne('sessions', { device }).catch(() => null);
  if (!row) return null;
  const d = decrypt(row.blob);
  return d || null;
}

async function flush(device) {
  const s = state.get(device);
  if (!s) return;
  try {
    const blob = encrypt({ creds: s.creds, keys: Object.fromEntries(s.keys) });
    await db.upsert('sessions', { device, blob, updated_at: new Date().toISOString() }, 'device');
    s.dirty = false;
  } catch (e) {
    console.error(`[authstate] flush failed for ${device}:`, e.message);
  }
}

export function getAuthState(device) {
  return { state: buildState(device), saveCreds: () => markCredsDirty(device) };
}

function buildState(device) {
  // This is sync per Baileys signature; hydration happens in hydrate() before socket start.
  const s = state.get(device) || { creds: {}, keys: new Map(), dirty: false };
  if (!state.has(device)) state.set(device, s);
  return {
    creds: s.creds,
    keys: {
      get(type, ids) {
        const out = {};
        for (const id of ids) {
          let v = s.keys.get(`${type}:${id}`);
          if (!v) continue;
          out[id] = v;
        }
        return out;
      },
      set(data) {
        for (const type of Object.keys(data)) {
          for (const [id, v] of Object.entries(data[type])) s.keys.set(`${type}:${id}`, v);
        }
        s.dirty = true;
      },
      clear() {
        s.keys.clear();
        s.dirty = true;
      },
    },
  };
}

function markCredsDirty(device) {
  const s = state.get(device);
  if (!s) return;
  s.dirty = true;
  // creds change is critical (registration) - flush immediately, debounce key-only changes
  flush(device);
}

export async function hydrate(device) {
  const blob = await loadBlob(device);
  let s = state.get(device);
  if (!s) {
    s = { creds: {}, keys: new Map(), dirty: false };
    state.set(device, s);
  }
  if (blob) {
    s.creds = blob.creds || s.creds;
    s.keys = new Map(Object.entries(blob.keys || {}));
  }
  if (!s.flushTimer) {
    s.flushTimer = setInterval(() => {
      if (s.dirty) flush(device);
    }, 20000);
    s.flushTimer.unref?.();
  }
  return !!blob;
}

export async function drop(device) {
  const s = state.get(device);
  if (s?.flushTimer) clearInterval(s.flushTimer);
  state.delete(device);
  try {
    await db.update('sessions', { device }, { blob: 'deleted', updated_at: new Date().toISOString() });
  } catch {}
}

export async function flushAll() {
  for (const device of state.keys()) await flush(device);
}

export function registeredDevices() {
  return [...state.keys()];
}
