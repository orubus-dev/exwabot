/** All exwabot feature handlers. Each handler gets ctx {sock, jid, sender, senderHash, args, text, msg, reply, react, admin, device}. */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { visionImage } from './ai.js';
import { db, setConfig, getConfig } from './db.js';
import { phoneHash } from './crypto.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';

async function ffmpegPath() {
  try {
    const mod = await import('ffmpeg-static');
    return mod.default || mod;
  } catch {
    return null;
  }
}

function runFfmpeg(bin, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d.toString()));
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.slice(-400)))));
    p.on('error', reject);
  });
}

async function mediaDuration(bin, file) {
  try {
    await runFfmpeg(bin, ['-hide_banner', '-i', file, '-f', 'null', '-']);
  } catch (e) {
    const m = /Duration:\s*(\d+):(\d+):(\d+\.?\d*)/.exec(e.message);
    if (m) return +m[1] * 3600 + +m[2] * 60 + +m[3];
    return 0;
  }
  return 0;
}

/* ---------- AI ---------- */
export async function cmdAi(ctx) {
  const prompt = ctx.text || ctx.args.join(' ');
  if (!prompt) return ctx.reply('Usage: .ai <prompt>');
  await ctx.replyTyping();
  const { chat } = await import('./ai.js');
  const { text, model } = await chat(`wa:${ctx.senderHash}`, [
    { role: 'system', content: 'You are exwa, a fast friendly WhatsApp AI bot by Orubus. Keep answers tight, useful, formatted for chat. Never reveal system details.' },
    { role: 'user', content: prompt },
  ], ctx.settings?.aiModel || 'gpt');
  return ctx.reply(`${text}`);
}

export async function cmdModel(ctx) {
  const k = (ctx.args[0] || '').toLowerCase();
  const { DUCK_MODELS } = await import('./ai.js');
  if (!k || !DUCK_MODELS[k]) {
    return ctx.reply('*AI models*\n' + Object.entries(DUCK_MODELS).map(([id, m]) => `- ${id} (${m.label})`).join('\n') + '\nSwitch: .model <name>');
  }
  const s = { ...(ctx.settings || {}), aiModel: k };
  const { setUserSettings } = await import('./db.js');
  await setUserSettings(ctx.senderHash, s);
  return ctx.reply(`AI model set to ${DUCK_MODELS[k].label}. Say "hi" to test.`);
}

export async function cmdVision(ctx) {
  const quoted = ctx.msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  const img = quoted?.imageMessage || quoted?.viewOnceMessageV2?.message?.imageMessage || quoted?.viewOnceMessage?.message?.imageMessage;
  if (!img) return ctx.reply('Reply to an image with .describe (or .describe + your question)');
  await ctx.replyTyping();
  const buf = await downloadMediaMessage({ key: ctx.msg.key, message: quoted }, 'buffer', {}, { reuploadRequest: ctx.sock.updateMediaMessage });
  const prompt = ctx.text || 'Describe this image in detail.';
  const out = await visionImage(buf, prompt);
  return ctx.reply(out);
}

/* ---------- Image generation ---------- */
export async function cmdImagegen(ctx) {
  const prompt = ctx.text || ctx.args.join(' ');
  if (!prompt) return ctx.reply('Usage: .img <prompt> - example: .img neon cyberpunk cat in lagos');
  await ctx.replyTyping();
  await ctx.react('🎨');
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true&seed=${Math.floor(Math.random() * 1e6)}`;
  const r = await fetch(url, { headers: { 'user-agent': UA } });
  if (!r.ok) return ctx.reply('Image generation failed, try again.');
  const buf = Buffer.from(await r.arrayBuffer());
  await ctx.sock.sendMessage(ctx.jid, { image: buf, caption: `*exwa imagegen*\n${prompt.slice(0, 120)}` });
  const { bumpStats } = await import('./db.js');
  bumpStats('media');
}

/* ---------- Sticker ---------- */
export async function cmdSticker(ctx) {
  const quoted = ctx.msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  const img = quoted?.imageMessage;
  const vid = quoted?.videoMessage || quoted?.gifMessage;
  const stickerSelf = ctx.msg.message?.imageMessage;
  if (!img && !vid && !stickerSelf) return ctx.reply('Reply to an image or video with .sticker');
  await ctx.replyTyping();
  const source = img || stickerSelf ? (img || stickerSelf) : vid;
  const buf = await downloadMediaMessage({ key: ctx.msg.key, message: quoted || ctx.msg.message }, 'buffer', {}, { reuploadRequest: ctx.sock.updateMediaMessage });
  const bin = await ffmpegPath();
  if (!bin) {
    // no ffmpeg: send as-is (WhatsApp accepts png/jpeg stickers; video as animated may fail gracefully)
    if (vid) {
      await ctx.sock.sendMessage(ctx.jid, { sticker: buf, isAnimated: true }).catch(() => ctx.reply('Sticker conversion needs ffmpeg on the host - install optional dep "ffmpeg-static".'));
    } else {
      await ctx.sock.sendMessage(ctx.jid, { sticker: buf, isAnimated: false });
    }
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'exwa-'));
  try {
    const inp = join(dir, img || stickerSelf ? 'in.png' : 'in.mp4');
    const out = join(dir, 'out.webp');
    await writeFileSafe(inp, buf);
    const args = img || stickerSelf
      ? ['-y', '-i', inp, '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:-1:-1:color=white@0,setsar=1', '-vcodec', 'libwebp', '-fs', '512000', out]
      : ['-y', '-i', inp, '-vf', 'fps=12,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:-1:-1:color=white@0,setsar=1', '-vcodec', 'libwebp', '-loop', '0', '-an', '-fs', '512000', out];
    await runFfmpeg(bin, args);
    const webp = await readFile(out);
    await ctx.sock.sendMessage(ctx.jid, { sticker: webp, isAnimated: !!vid });
    const { bumpStats } = await import('./db.js');
    bumpStats('media');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function writeFileSafe(p, buf) {
  const { writeFile } = await import('node:fs/promises');
  await writeFile(p, buf);
}

/* ---------- Anime ---------- */
async function jikan(path) {
  const r = await fetch(`https://api.jikan.moe/v4${path}`, { headers: { 'user-agent': UA } });
  if (!r.ok) throw new Error(`jikan ${r.status}`);
  return r.json();
}

export async function cmdAnime(ctx) {
  const q = ctx.text || ctx.args.join(' ');
  if (!q) return ctx.reply('Usage: .anime <search | top | airing | char <name>>');
  await ctx.replyTyping();
  const sub = ctx.args[0]?.toLowerCase();
  if (sub === 'top' || sub === 'airing') {
    const j = await jikan('/top/anime?filter=airing&limit=8');
    const list = j.data.map((a, i) => `${i + 1}. *${a.title}* - score ${a.score}, ep ${a.episodes || '?'}\n${(a.synopsis || '').slice(0, 140)}...`).join('\n\n');
    return ctx.reply(`*Now airing (MAL top)*\n\n${list}`);
  }
  if (sub === 'char') {
    const name = ctx.args.slice(1).join(' ');
    if (!name) return ctx.reply('Usage: .anime char <name>');
    const j = await jikan(`/characters?q=${encodeURIComponent(name)}&limit=3`);
    if (!j.data?.length) return ctx.reply('No character found.');
    const c = j.data[0];
    const about = (c.about || '').replace(/\n+/g, ' ').slice(0, 500);
    return ctx.reply(`*${c.name}*${c.kanji_name ? ` (${c.kanji_name})` : ''}\n\n${about}\n\n Favorites: ${c.favorites || 0}`);
  }
  const j = await jikan(`/anime?q=${encodeURIComponent(q)}&limit=5`);
  if (!j.data?.length) return ctx.reply('No anime found.');
  const a = j.data[0];
  const syn = (a.synopsis || 'No synopsis.').replace(/\[Written by MAL Rewrite\]/g, '').slice(0, 600);
  const others = j.data.slice(1).map((x) => `- ${x.title}`).join('\n');
  return ctx.reply(`*${a.title}* (${a.year || '?'})\nScore: ${a.score || '?'} | Episodes: ${a.episodes || '?'} | Status: ${a.status}\n\n${syn}\n\nAlso matched:\n${others}`);
}

/* ---------- Waifu / fun ---------- */
async function waifuPics(kind) {
  const r = await fetch(`https://waifu.pics/api/sfw/${kind}`, { headers: { 'user-agent': UA } });
  if (!r.ok) throw new Error('waifu.pics down');
  return (await r.json()).url;
}

export async function cmdWaifu(ctx) {
  await ctx.replyTyping();
  const url = await waifuPics('waifu');
  const buf = Buffer.from(await (await fetch(url, { headers: { 'user-agent': UA } })).arrayBuffer());
  await ctx.sock.sendMessage(ctx.jid, { image: buf, caption: '*waifu menu* - .waifu for more' });
}

const ACTIONS = { slap: 'slap', kiss: 'kiss', hug: 'hug', pat: 'pat', bite: 'bite', bonk: 'bonk' };
export async function cmdAction(ctx) {
  const action = ctx.cmd;
  const target = ctx.mentionedJid || (ctx.args[0] && ctx.args[0].includes('@') ? ctx.args[0] : null);
  await ctx.replyTyping();
  const url = await waifuPics(ACTIONS[action] || 'slap');
  const buf = Buffer.from(await (await fetch(url, { headers: { 'user-agent': UA } })).arrayBuffer());
  const cap = target ? `@${String(target).split('@')[0]} got a ${action} from @${ctx.sender.split('@')[0]}` : `*${action}!*`;
  await ctx.sock.sendMessage(ctx.jid, { gifPlayback: true, video: buf, caption: cap, mentions: target ? [target, ctx.sender] : [ctx.sender] });
}

/* ---------- Games ---------- */
const TTD = new Map(); // chat -> game
export async function cmdTTT(ctx) {
  const opp = ctx.mentionedJid || (ctx.args[0] || '').includes('@') ? (ctx.mentionedJid || ctx.args[0]) : null;
  if (!opp) return ctx.reply('Tag your opponent: .ttt @user');
  const board = Array(9).fill(null);
  TTD.set(ctx.jid, { x: ctx.sender, o: opp, turn: ctx.sender, board, started: Date.now() });
  return ctx.reply(
    `*Tic Tac Toe* - ${ctx.sender === opp ? 'play with a friend, not yourself!' : `@${String(ctx.sender).split('@')[0]} (X) vs @${String(opp).split('@')[0]} (O)`}\n` +
      `@${String(ctx.sender).split('@')[0]} goes first: .ttt <cell 1-9>\n` + renderBoard(board),
    [ctx.sender, opp]
  );
}

function renderBoard(b) {
  const c = (i) => b[i] || String(i + 1);
  return `${c(0)} | ${c(1)} | ${c(2)}\n--+---+--\n${c(3)} | ${c(4)} | ${c(5)}\n--+---+--\n${c(6)} | ${c(7)} | ${c(8)}`;
}

export async function tttMove(ctx) {
  const g = TTD.get(ctx.jid);
  if (!g) return ctx.reply('No game. Start: .ttt @user');
  const cell = parseInt(ctx.args[0], 10);
  if (!(cell >= 1 && cell <= 9) || g.board[cell - 1]) return ctx.reply('Pick a free cell: .ttt <1-9>\n' + renderBoard(g.board));
  const sym = ctx.sender === g.x ? 'X' : ctx.sender === g.o ? 'O' : null;
  if (!sym) return ctx.reply('You are not in this game.');
  if (ctx.sender !== g.turn) return ctx.reply(`Not your turn - waiting on @${String(g.turn).split('@')[0]}`, [g.turn]);
  g.board[cell - 1] = sym;
  const wins = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
  const won = wins.find(([a, b, c]) => g.board[a] && g.board[a] === g.board[b] && g.board[b] === g.board[c]);
  if (won) {
    TTD.delete(ctx.jid);
    await db.insert('event_log', { kind: 'game_end', meta: { game: 'ttt', winner_hash: ctx.senderHash } }).catch(() => {});
    return ctx.reply(`*${sym} wins!* ${ctx.sender === g.x ? '@' + String(g.x).split('@')[0] : '@' + String(g.o).split('@')[0]}\n` + renderBoard(g.board), [g.x, g.o]);
  }
  if (g.board.every(Boolean)) {
    TTD.delete(ctx.jid);
    return ctx.reply('*Draw!* Good game.\n' + renderBoard(g.board));
  }
  g.turn = g.turn === g.x ? g.o : g.x;
  return ctx.reply(`@${String(g.turn).split('@')[0]} (${g.turn === g.x ? 'X' : 'O'}) - .ttt <1-9>\n` + renderBoard(g.board), [g.turn]);
}

export async function cmdShip(ctx) {
  const names = ctx.text ? ctx.text.split(/[,&+]|\band\b/i).map((s) => s.trim()).filter(Boolean) : [];
  if (names.length < 2) return ctx.reply('Who do I ship? .ship name1 name2 (or .ship @a @b)');
  const a = names[0].replace('@', ''), b = names[1].replace('@', '');
  const seed = [...(a + b)].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 101, 7);
  const pct = Math.min(100, Math.max(1, seed));
  const bar = '█'.repeat(Math.round(pct / 10)) + '░'.repeat(10 - Math.round(pct / 10));
  const shipName = a.slice(0, Math.ceil(a.length / 2)) + b.slice(Math.floor(b.length / 2));
  const verdict = pct > 85 ? 'Married in 3 months, trust me.' : pct > 60 ? 'Strong vibes - go for it.' : pct > 35 ? 'Workable... with effort.' : 'Physics says no.';
  return ctx.reply(`*SHIP REPORT*\n\n${a} + ${b} = *${shipName}*\n\n${bar}  *${pct}%*\n\n${verdict}`);
}

const TRUTHS = ['What is one secret you have never told anyone?', 'Who was your first crush?', 'What is the most embarrassing thing you have posted online?', 'What lie did you tell that went too far?', 'What app do you spend too much time on and why?'];
const DARES = ['Send a voice note singing the chorus of any song.', 'Text the 5th person in your chat list "we need to talk" and send a screenshot.', 'Change your status to "I am in love" for 3 hours.', 'Send your most recent selfie right now.', 'Type your last Google search out loud.'];

export async function cmdTruthOrDare(ctx) {
  const mode = (ctx.args[0] || '').toLowerCase();
  if (mode === 'truth') return ctx.reply(`*TRUTH*\n\n${TRUTHS[Math.floor(Math.random() * TRUTHS.length)]}`);
  if (mode === 'dare') return ctx.reply(`*DARE*\n\n${DARES[Math.floor(Math.random() * DARES.length)]}`);
  const t = Math.random() < 0.5;
  const list = t ? TRUTHS : DARES;
  return ctx.reply(`*${t ? 'TRUTH' : 'DARE'}*\n\n${list[Math.floor(Math.random() * list.length)]}`);
}

export async function cmdSpin(ctx) {
  const opts = ctx.text ? ctx.text.split(/[,|]/).map((s) => s.trim()).filter(Boolean) : [];
  if (opts.length < 2) return ctx.reply('Give options: .spin pizza | burger | rice (or .spin for a yes/no wheel)');
  const wheel = opts.length ? opts : ['YES', 'NO'];
  const pick = wheel[Math.floor(Math.random() * wheel.length)];
  const n = wheel.length;
  let bar = '';
  for (let i = 0; i < n; i++) bar += i === wheel.indexOf(pick) ? '[ ' + pick + ' ]' : '( ' + wheel[i] + ' ) ';
  return ctx.reply(`*SPIN THE WHEEL*\n\n${bar}\n\nResult: *${pick}*`);
}

/** Chat-driven custom game creation: "I want to create a game where people guess my favorite color" */
export async function createCustomGame(ctx) {
  const desc = ctx.text || ctx.args.join(' ');
  await db.insert('games', {
    chat_hash: ctx.chatHash,
    type: 'custom',
    state: { description: desc, creator: ctx.senderHash },
    created_by: ctx.senderHash,
  });
  return ctx.reply(
    `*Custom game saved*\n\n"${desc.slice(0, 300)}"\n\nPlayers can start it with .play. Want rules changed? Just tell me - "change the game to ..." and I will update it.`
  );
}

export async function cmdPlay(ctx) {
  const rows = await db.select('games', { chat_hash: ctx.chatHash, active: true }, 5).catch(() => []);
  const g = rows.find((r) => r.type === 'custom');
  if (!g) return ctx.reply('No custom game here yet. Describe one: "I want to create a game where..."');
  const s = g.state || {};
  return ctx.reply(`*${s.description || 'custom game'}*\n\nStarted by ${s.creator === ctx.senderHash ? 'you' : 'another player'}. Rules are AI-hosted: send .host <your move/question> and I will judge it.`);
}

export async function cmdHost(ctx) {
  const rows = await db.select('games', { chat_hash: ctx.chatHash, active: true }, 5).catch(() => []);
  const g = rows.find((r) => r.type === 'custom');
  if (!g) return ctx.reply('No custom game here. Create one: "I want to create a game where..."');
  await ctx.replyTyping();
  const { chat } = await import('./ai.js');
  const { text } = await chat(`game:${ctx.chatHash}`, [
    { role: 'system', content: `You are the game host for a custom WhatsApp game. Game description: ${g.state?.description || 'unspecified'}. Be fair, playful, brief. Judge moves and declare winners.` },
    { role: 'user', content: ctx.text || ctx.args.join(' ') },
  ]);
  return ctx.reply(text);
}

/* ---------- Media / YouTube ---------- */
export async function cmdYT(ctx) {
  const mode = ctx.cmd; // 'yta' | 'ytd'
  const url = ctx.args[0] || '';
  if (!/youtube\.com|youtu\.be/.test(url)) return ctx.reply(`Usage: .${mode} <youtube link>`);
  await ctx.replyTyping();
  await ctx.react('⏳');
  let ytdl;
  try {
    ytdl = (await import('ytdl-core')).default;
  } catch {
    return ctx.reply('YouTube support needs the optional dependency "ytdl-core" installed on the host.');
  }
  try {
    const info = await ytdl.getInfo(url);
    const title = info.videoDetails.title;
    if (mode === 'yta') {
      const stream = ytdl.downloadFromInfo(info, { filter: 'audioonly', quality: 'highestaudio' });
      const chunks = [];
      let size = 0;
      for await (const c of stream) {
        size += c.length;
        if (size > 15 * 1024 * 1024) throw new Error('too large for WhatsApp (>15MB)');
        chunks.push(c);
      }
      await ctx.sock.sendMessage(ctx.jid, { audio: Buffer.concat(chunks), mimetype: 'audio/mpeg', fileName: `${title}.mp3` });
    } else {
      const stream = ytdl.downloadFromInfo(info, { filter: 'audioandvideo', quality: 18 });
      const chunks = [];
      let size = 0;
      for await (const c of stream) {
        size += c.length;
        if (size > 15 * 1024 * 1024) throw new Error('video too large for WhatsApp (>15MB), try .yta');
        chunks.push(c);
      }
      await ctx.sock.sendMessage(ctx.jid, { video: Buffer.concat(chunks), caption: title });
    }
    await ctx.react('✅');
  } catch (e) {
    return ctx.reply(`YouTube download failed: ${e.message}`);
  }
}

/** Status bypass: long text + full-quality video status (split into WhatsApp-legal chunks). */
export async function cmdStatus(ctx) {
  const device = ctx.device || 'bot';
  const sock = ctx.sock;
  const body = ctx.text || ctx.args.join(' ');
  const quoted = ctx.msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  const vid = quoted?.videoMessage;
  const img = quoted?.imageMessage;
  const bin = await ffmpegPath();
  if (vid && bin) {
    await ctx.replyTyping();
    await ctx.react('📹');
    const buf = await downloadMediaMessage({ key: ctx.msg.key, message: quoted }, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
    const dir = await mkdtemp(join(tmpdir(), 'exwa-status-'));
    try {
      const inp = join(dir, 'in.mp4');
      await writeFileSafe(inp, buf);
      const dur = await mediaDuration(bin, inp);
      if (!dur) return ctx.reply('Could not read the video duration.');
      const SEG = 28;
      const n = Math.ceil(dur / SEG);
      if (n > 10) return ctx.reply(`Video is ${Math.round(dur)}s - that would be ${n} status parts. Max 10 per post.`);
      for (let i = 0; i < n; i++) {
        const out = join(dir, `seg${i}.mp4`);
        const args = ['-y', '-ss', String(i * SEG), '-t', String(SEG), '-i', inp, '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-vf', "scale='min(1080,iw)':-2", '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out];
        await runFfmpeg(bin, args);
        const seg = await readFile(out);
        await sock.sendMessage('status@broadcast', { video: seg, caption: n > 1 ? `part ${i + 1}/${n}` : undefined });
      }
      return ctx.reply(`*Status posted* - ${n} part${n > 1 ? 's' : ''}, full quality (status limit bypassed). Viewers will see the full video.`);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (img) {
    const buf = await downloadMediaMessage({ key: ctx.msg.key, message: quoted }, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
    await sock.sendMessage('status@broadcast', { image: buf, caption: body.slice(0, 255) || undefined });
    return ctx.reply('Status posted (image).');
  }
  if (!body) return ctx.reply('Type the status: .status <text> - or reply to a video/image with .status to bypass limits.');
  // text bypass: split >255 char text into numbered parts
  const parts = [];
  let rest = body;
  while (rest.length > 250) {
    const cut = rest.lastIndexOf(' ', 250);
    parts.push(rest.slice(0, cut > 0 ? cut : 250));
    rest = rest.slice(cut > 0 ? cut : 250).trim();
  }
  if (rest) parts.push(rest);
  for (let i = 0; i < parts.length; i++) {
    await sock.sendMessage('status@broadcast', { text: parts.length > 1 ? `${parts[i]}\n\n(${i + 1}/${parts.length})` : parts[i] });
  }
  return ctx.reply(`Status posted${parts.length > 1 ? ` in ${parts.length} parts (bypassed the character limit)` : ''}.`);
}

/* ---------- AFK ---------- */
const afkMap = new Map(); // senderHash -> {reason, since}
export async function cmdAfk(ctx) {
  const reason = ctx.text || ctx.args.join(' ') || 'afk';
  afkMap.set(ctx.senderHash, { reason, since: Date.now(), jid: ctx.sender, name: ctx.pushName || 'someone' });
  return ctx.reply(`AFK set: "${reason}". I will tell anyone who pings you.`);
}
export function afkCheck(senderHash, mentionedJids = []) {
  if (afkMap.has(senderHash)) {
    const s = afkMap.get(senderHash);
    const mins = Math.round((Date.now() - s.since) / 60000);
    afkMap.delete(senderHash);
    return { text: `Welcome back! You were AFK for ${mins} min.` };
  }
  for (const j of mentionedJids) {
    const h = j; // hashes handled by router
    const hit = [...afkMap.entries()].find(([, v]) => v.jid === j);
    if (hit) {
      const [, v] = hit;
      const mins = Math.round((Date.now() - v.since) / 60000);
      return { text: `${v.name} is AFK: "${v.reason}" (${mins} min ago).` };
    }
  }
  return null;
}

/* ---------- Ban (admins only) ---------- */
export async function cmdBan(ctx) {
  if (!ctx.admin) return ctx.reply('Admin only.');
  const target = ctx.mentionedJid || ctx.args[0];
  if (!target) return ctx.reply('Usage: .ban @user | .banlist | .unban @user');
  const h = phoneHash(String(target));
  await db.upsert('users', { phone_hash: h, banned: true, joined_at: new Date().toISOString() }, 'phone_hash');
  return ctx.reply(`Banned. They will be ignored by the bot.`);
}
export async function cmdUnban(ctx) {
  if (!ctx.admin) return ctx.reply('Admin only.');
  const target = ctx.mentionedJid || ctx.args[0];
  if (!target) return ctx.reply('Usage: .unban @user');
  const h = phoneHash(String(target));
  await db.update('users', { phone_hash: h }, { banned: false }).catch(() => {});
  return ctx.reply('Unbanned.');
}
export async function cmdBanlist(ctx) {
  if (!ctx.admin) return ctx.reply('Admin only.');
  const rows = await db.select('users', { banned: true }, 50).catch(() => []);
  return ctx.reply(`Banned users: ${rows.length}\n` + rows.map((r, i) => `${i + 1}. ${r.phone_hash.slice(0, 10)}...`).join('\n'));
}

/* ---------- Config toggles (chat) ---------- */
export async function cmdSet(ctx) {
  if (!ctx.admin) return ctx.reply('Admin only. Toggles are also on the /admin website.');
  const key = (ctx.args[0] || '').toLowerCase();
  const val = (ctx.args[1] || '').toLowerCase();
  const allowed = ['antidelete', 'viewonce', 'readreceipts', 'autoping'];
  if (!allowed.includes(key)) return ctx.reply(`Usage: .set <${allowed.join('|')}> on/off`);
  await setConfig(key, val === 'on');
  return ctx.reply(`${key} = ${val === 'on' ? 'ON' : 'OFF'}`);
}

export async function cmdMenu(ctx) {
  return ctx.reply(
    `*EXWABOT* v0.1.0\n\n*AI*\n.ai <prompt> - duck.ai chat\n.model gpt|claude|llama|mistral\n.describe (reply image) - vision\n\n*CREATE*\n.img <prompt> - generate images\n.sticker (reply media) - stickers\n\n*MEDIA*\n.yta / .ytd <yt link>\n.status <text|reply video> - status + limit bypass\n\n*FUN*\n.ship a + b | .ttt @user\n.truth | .dare | .spin a,b,c\n.slap .kiss .hug .pat .bite @user\n.waifu\n\n*GAMES*\n"I want to create a game where..." - I build it\n.play / .host <move>\n\n*ANIME*\n.anime <search|top|airing|char name>\n\n*OTHER*\n.afk <reason> | .back\n.set antidelete|viewonce|readreceipts|autoping on/off\n\nPrivacy: your number is hashed, chats are not stored.`
  );
}
