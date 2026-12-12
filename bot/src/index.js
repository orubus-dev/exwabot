/** exwabot entrypoint. Env: EXWABOT_DB_URL, EXWABOT_DB_SERVICE, SESSION_SECRET, ENGINE_TOKEN, ADMIN_PASSCODE. */
import { startSession, startHttpServer, startLoops, graceful, requestPairingCode } from './engine.js';
import { db } from './db.js';

const PORT = Number(process.env.PORT || 8787);

async function main() {
  // sanity: DB reachable
  try {
    await db.maybeOne('bot_heartbeat', { id: 1 });
    console.log('[exwa] database ok');
  } catch (e) {
    console.error('[exwa] database unreachable:', e.message);
    process.exit(1);
  }

  // CLI quick pairing: `npm run pair` then paste number when asked
  const idx = process.argv.indexOf('--pair');
  if (idx !== -1) {
    const phone = process.argv[idx + 1] || process.env.PAIR_PHONE;
    if (!phone) {
      console.error('Usage: npm run pair -- 2348012345678');
      process.exit(1);
    }
    console.log('Requesting pairing code for', phone.replace(/.(?=.{3})/g, '*'), '- enter it in WhatsApp: Settings > Linked devices > Link a device > Link with phone number instead');
    const { code } = await requestPairingCode(phone, 'bot');
    console.log('PAIRING CODE:', code);
    return;
  }

  startHttpServer(PORT);
  startLoops();

  // restore bot session if it exists; restore client sessions too
  const rows = await db.select('sessions', {}, 20).catch(() => []);
  for (const r of rows) {
    if (r.blob === 'deleted') continue;
    const device = r.device;
    if (device === 'bot' || device.startsWith('exwa:')) {
      startSession(device).catch((e) => console.error(`[exwa] restore ${device}:`, e.message));
    }
  }

  console.log('[exwa] engine up - waiting for connections. Link the bot number on the website /admin, or run: npm run pair -- <number>');
}

process.on('SIGINT', graceful);
process.on('SIGTERM', graceful);
main().catch((e) => {
  console.error('[exwa] fatal:', e);
  process.exit(1);
});
