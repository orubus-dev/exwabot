# exwabot

**WhatsApp bot platform (Excalibur project)** - AI chat on the duck.ai route, image generation, image understanding, games you build by chatting, anime, stickers, anti-delete, view-once reveal, status bypass, AFK/ban menus - with a privacy-first design: phone numbers are hashed, sessions are AES-256-GCM encrypted, chats are never stored.

- Site: https://exwabot.pages.dev
- Admin: https://exwabot.pages.dev/admin
- Client app (exwa): https://exwa.pages.dev (repo: `exwhatsapp`)

## Feature map

| Area | What you get |
|---|---|
| AI | `.ai` duck.ai route (GPT-4o mini / Claude / Llama 3.3 / Mistral, `.model` to switch), auto fallback |
| Vision | reply to a photo with `.describe` |
| Create | `.img <prompt>` image generation, `.sticker` stickers (animated too) |
| Games | `.ttt @user`, `.ship a + b`, `.truth`, `.dare`, `.spin a,b,c`, custom games: say "I want to create a game where..." then `.play` / `.host` |
| Anime | `.anime <search>`, `.anime top`, `.anime airing`, `.anime char <name>` |
| Waifu/fun | `.waifu`, `.slap` `.kiss` `.hug` `.pat` `.bite` `.bonk @user` |
| Media | `.yta` / `.ytd` YouTube audio/video, `.status` status posting with **limit bypass** (long text split, video split into 28s full-quality parts) |
| Stealth | anti-delete (deleted messages revealed), view-once reveal, **no blue ticks by default**, last-seen off |
| Ops | `.afk <reason>`, `.back`, `.ban` `.unban` `.banlist`, `.set antidelete/viewonce/readreceipts/autoping on|off`, auto pinger, live heartbeat on the website |

## Architecture

```
exwabot/
├── bot/            # the engine (Node 20+, Baileys)
│   └── src/
│       ├── index.js       entrypoint (npm start / npm run pair)
│       ├── engine.js      sessions, pairing codes, anti-delete, heartbeat, HTTP API
│       ├── authstate.js   encrypted remote session store (Supabase)
│       ├── router.js      command + natural-language routing
│       ├── features.js    all feature handlers
│       ├── ai.js          duck.ai provider + Pollinations fallback
│       ├── db.js          Supabase REST client
│       └── crypto.js      AES-256-GCM + phone hashing
└── web/            # Cloudflare Pages site + /api functions (admin, pairing proxy, client API)
```

**One engine, many sessions**: the bot session (`bot`) plus any number of `exwa:` client sessions (for the exwa app) run side by side in the same process. Sessions persist encrypted and auto-restore on restart.

## Run the engine

Any Node 20+ host works (your PC, Railway, Render, Fly, Docker):

```bash
git clone https://github.com/orubus-dev/exwabot && cd exwabot
npm install
cp .env.example .env    # fill in the values
npm start               # engine up: HTTP API + heartbeat, restores saved sessions
```

Pair the bot number:

```bash
npm run pair -- 2348012345678     # prints an 8-char code
# OR use the website: /admin > Link the bot number > Get pairing code
```

On the phone: **Settings > Linked devices > Link a device > Link with phone number instead** - type the code. No QR code anywhere.

Deploy configs included: `railway.json`, `render.yaml`, `fly.toml`, `Dockerfile` (includes ffmpeg for stickers + status bypass).

## Environment

| Var | Used by | Purpose |
|---|---|---|
| `EXWABOT_DB_URL`, `EXWABOT_DB_SERVICE` | engine + site | Supabase project (bot state) |
| `SESSION_SECRET` | engine | AES-256-GCM key for session blobs |
| `PHONE_PEPPER` | engine | salt for phone hashes |
| `ENGINE_TOKEN` | engine + site | shared secret for the internal HTTP API |
| `ADMIN_PASSCODE` | site | unlocks `/admin` |
| `ENGINE_URL` | site | where the engine runs (e.g. `https://exwabot-engine.up.railway.app`) |
| `DISCORD_BOT_TOKEN` (optional) | engine | enables the Discord bridge with the same features |

## Privacy

- Phone numbers: never stored raw - salted SHA-256 only (pepper lives in your env, not the DB).
- Sessions: encrypted with AES-256-GCM before storage.
- Message content: not persisted. A per-chat in-memory ring buffer (last 200) powers anti-delete only.
- The site has zero third-party scripts, zero analytics.

## Sites

- Landing + live status + privacy: this repo's `web/` -> https://exwabot.pages.dev
- `/admin`: passcode-protected - link the bot number, toggle anti-delete / view-once / read receipts / auto pinger, manage admin numbers.
- exwa client: `exwhatsapp` repo -> https://exwa.pages.dev
