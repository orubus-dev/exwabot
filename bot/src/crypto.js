import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const SECRET = process.env.SESSION_SECRET || process.env.ENGINE_TOKEN || 'exwa-dev-secret-change-me';
const KEY = createHash('sha256').update(SECRET).digest();
const PEPPER = process.env.PHONE_PEPPER || SECRET + ':pepper';

export function encrypt(obj) {
  const iv = randomBytes(12);
  const data = Buffer.from(JSON.stringify(obj), 'utf8');
  const c = createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([c.update(data), c.final()]);
  return `${iv.toString('base64')}.${c.getAuthTag().toString('base64')}.${enc.toString('base64')}`;
}

export function decrypt(payload) {
  try {
    const [iv, tag, enc] = String(payload).split('.');
    const c = createDecipheriv('aes-256-gcm', KEY, Buffer.from(iv, 'base64'));
    c.setAuthTag(Buffer.from(tag, 'base64'));
    return JSON.parse(Buffer.concat([c.update(Buffer.from(enc, 'base64')), c.final()]).toString('utf8'));
  } catch {
    return null;
  }
}

/** Privacy: phone numbers are never stored raw - only salted SHA-256. */
export function phoneHash(phone) {
  return createHash('sha256').update(`${PEPPER}:${String(phone).replace(/[^0-9]/g, '')}`).digest('hex');
}

export function sha(s) {
  return createHash('sha256').update(String(s)).digest('hex');
}

export function normalizePhone(p) {
  const digits = String(p).replace(/[^0-9]/g, '');
  return digits;
}
