/** Command router + natural-language intent handling. */
import * as F from './features.js';
import { db, isBanned, isAdminPhone, getUserSettings, setUserSettings, setConfig, getConfig, bumpStats, touchUser } from './db.js';
import { phoneHash } from './crypto.js';

export const PREFIX = '.';

const COMMANDS = {
  menu: F.cmdMenu, help: F.cmdMenu,
  ai: F.cmdAi, model: F.cmdModel,
  describe: F.cmdVision, vision: F.cmdVision,
  img: F.cmdImagegen, image: F.cmdImagegen,
  sticker: F.cmdSticker, s: F.cmdSticker,
  anime: F.cmdAnime,
  waifu: F.cmdWaifu,
  slap: F.cmdAction, kiss: F.cmdAction, hug: F.cmdAction, pat: F.cmdAction, bite: F.cmdAction, bonk: F.cmdAction,
  ttt: F.cmdTTT,
  ship: F.cmdShip,
  truth: async (ctx) => F.cmdTruthOrDare({ ...ctx, args: ['truth'] }),
  dare: async (ctx) => F.cmdTruthOrDare({ ...ctx, args: ['dare'] }),
  tod: F.cmdTruthOrDare,
  spin: F.cmdSpin,
  play: F.cmdPlay,
  host: F.cmdHost,
  yta: F.cmdYT, ytd: F.cmdYT, song: F.cmdYT, video: F.cmdYT,
  status: F.cmdStatus,
  afk: F.cmdAfk,
  back: async (ctx) => F.afkCheck(ctx.senderHash) || ctx.reply('You were not AFK.'),
  ban: F.cmdBan, unban: F.cmdUnban, banlist: F.cmdBanlist,
  set: F.cmdSet,
  ping: async (ctx) => ctx.reply(`pong - uptime ${Math.floor(process.uptime())}s`),
};

const GAME_INTENT_RE = /(i\s*want\s*to\s*create|create|make|build)\s+(a|an|my)?\s*(new\s*)?(game|quiz|challenge|contest)/i;
const ADMIN_INTENT_RE = /(make|add)\s+(me\s+)?admin/i;

export async function handleMessage(sock, device, msg, cache) {
  const m = msg.message;
  if (!m) return;
  const sender = msg.key.participant || msg.key.remoteJid;
  if (sender?.endsWith('@broadcast') || sender?.endsWith('@status')) return;
  const jid = msg.key.remoteJid;
  const senderHash = phoneHash(sender);
  const chatHash = phoneHash(jid);

  try {
    // banned?
    if (await isBanned(senderHash)) return;

    // settings + user touch
    const settings = await getUserSettings(senderHash);
    touchUser(senderHash, msg.pushName || null);

    await bumpStats('messages_seen');

    // view-once reveal
    const cfgViewOnce = await getConfig('viewonce', true);
    const vo = m.viewOnceMessageV2?.message || m.viewOnceMessageV2Extension?.message || m.viewOnceMessage?.message;
    if (cfgViewOnce && vo) {
      try {
        await sock.sendMessage(jid, { ...vo, caption: (vo.imageMessage?.caption || vo.videoMessage?.caption || '') + '\n\n_view-once revealed by exwa_' });
      } catch {}
    }

    // anti-delete bookkeeping
    if (cache && typeof cache.add === 'function') cache.add(jid, msg);

    // AFK context
    const mentions = m.ephemeralMessage?.message?.extendedTextMessage?.contextInfo?.mentionedJid || m.extendedTextMessage?.contextInfo?.mentionedJid || [];
    const afkReply = F.afkCheck(senderHash, mentions);
    const reply = (text, mentionsList = []) =>
      sock.sendMessage(jid, { text, mentions: mentionsList.length ? mentionsList : undefined });
    const replyTyping = () => sock.sendPresenceUpdate('composing', jid);
    const react = (emoji) => sock.sendMessage(jid, { react: { text: emoji, key: msg.key } });
    const ctxBase = {
      sock, jid, sender, senderHash, chatHash, msg, settings,
      admin: await isAdminPhone(senderHash),
      device,
      mentionedJid: mentions[0] || null,
      mentionedJids: mentions,
      pushName: msg.pushName,
      reply, replyTyping, react,
      readReceipts: settings.readReceipts !== true, // privacy default: NO blue ticks
    };

    if (afkReply && afkReply.text && afkReply.text.startsWith('Welcome back')) {
      await reply(afkReply.text);
    }

    // extract command text (from text/caption)
    const body =
      m.conversation ||
      m.extendedTextMessage?.text ||
      m.imageMessage?.caption ||
      m.videoMessage?.caption ||
      m.ephemeralMessage?.message?.conversation ||
      m.ephemeralMessage?.message?.extendedTextMessage?.text ||
      '';

    if (!body) return;

    // admin-only AFK notify for mentioned users
    if (afkReply && !afkReply.text.startsWith('Welcome back')) await reply(afkReply.text);

    // command parse
    const isCmd = body.startsWith(PREFIX) || body.startsWith('/');
    if (isCmd) {
      const raw = body.slice(body.startsWith(PREFIX) ? 1 : 1).trim();
      const [cmd, ...args] = raw.split(/\s+/);
      const name = cmd.toLowerCase();
      const rest = args.join(' ');

      // tic tac toe move: ".ttt 5" when game active in chat
      if (name === 'ttt' && /^\d+$/.test(args[0] || '')) {
        await bumpStats('commands');
        return F.tttMove({ ...ctxBase, args });
      }

      const handler = COMMANDS[name];
      if (handler) {
        await bumpStats('commands');
        try {
          await handler({ ...ctxBase, args, text: rest, cmd: name });
        } catch (e) {
          console.error(`[router] ${name} failed:`, e.message);
          await reply(`That failed: ${e.message}`.slice(0, 200));
        }
        return;
      }
      if (name === 'create' || name === 'game') {
        await bumpStats('commands');
        return F.createCustomGame({ ...ctxBase, args, text: rest });
      }
      // unknown command -> treat as NL prompt to AI
      await bumpStats('commands');
      await F.cmdAi({ ...ctxBase, args, text: raw });
      return;
    }

    // natural language
    if (GAME_INTENT_RE.test(body)) {
      await replyTyping();
      const { chat } = await import('./ai.js');
      const { text } = await chat(`nl:${chatHash}`, [
        { role: 'system', content: 'You are exwa. The user wants to create a custom game inside WhatsApp. Restate their game idea clearly as rules (3-6 bullet points), ask at most one clarifying question, and end with: "Confirm and I will build it."' },
        { role: 'user', content: body },
      ]);
      await reply(`${text}\n\nSay "confirm" and it becomes playable with .play / .host.`, []);
      // store as pending
      await db.insert('event_log', { kind: 'game_intent', meta: { chat_hash: chatHash, desc: body.slice(0, 300) } }).catch(() => {});
      return;
    }

    if (/^confirm/i.test(body.trim())) {
      const logs = await db.select('event_log', { kind: 'game_intent' }, 5).catch(() => []);
      const mine = logs.reverse().find((l) => l.meta?.chat_hash === chatHash);
      if (mine) {
        await db.insert('games', { chat_hash: chatHash, type: 'custom', state: { description: mine.meta.desc, creator: senderHash }, created_by: senderHash });
        await reply('Game built. Use .play to start it and .host <move> to play.');
        return;
      }
    }

    if (ADMIN_INTENT_RE.test(body) && (await isAdminPhone(senderHash))) {
      await reply('You are already an admin.');
      return;
    }

    // default: treat plain messages to the bot as AI chat
    if (!jid.endsWith('@g.us') || mentions.includes(sock.user?.id)) {
      await bumpStats('commands');
      await F.cmdAi({ ...ctxBase, args: [], text: body });
    }
  } catch (e) {
    console.error('[router] unhandled:', e.message);
  }
}
