/** Optional Discord bridge: same feature set, invoked from Discord. Enable with DISCORD_BOT_TOKEN. */
export async function startDiscord(featureRouter) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) return null;
  let discord;
  try {
    discord = await import('discord.js');
  } catch {
    console.warn('[discord] discord.js not installed - bridge disabled');
    return null;
  }
  const { Client, GatewayIntentBits, Partials } = discord;
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.DirectMessages],
    partials: [Partials.Channel],
  });
  client.on('messageCreate', async (m) => {
    try {
      if (m.author.bot) return;
      const out = await featureRouter({ source: 'discord', text: m.content, mentions: m.mentions.users, reply: (t) => m.reply(t.slice(0, 2000)) });
      if (out) await m.reply(String(out).slice(0, 2000));
    } catch (e) {
      console.error('[discord]', e.message);
    }
  });
  await client.login(token);
  console.log('[discord] bridge online');
  return client;
}
