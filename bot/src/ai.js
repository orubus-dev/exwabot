/** AI providers: duck.ai (DuckDuckGo AI chat, reverse route) with Pollinations fallback. */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const DUCK_MODELS = {
  gpt: { id: 'gpt-4o-mini', label: 'GPT-4o mini' },
  claude: { id: 'claude-3-haiku-20240307', label: 'Claude 3 Haiku' },
  llama: { id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', label: 'Llama 3.3 70B' },
  mistral: { id: 'mistral-small-3-24b-instruct-2501', label: 'Mistral Small 3' },
};

const vqdCache = new Map(); // key -> { vqd, model, ts }
const VQD_TTL = 5 * 60 * 1000;

async function getVqd(key, model) {
  const c = vqdCache.get(key);
  if (c && c.model === model && Date.now() - c.ts < VQD_TTL && c.vqd) return c.vqd;
  const r = await fetch('https://duckduckgo.com/duckchat/v1/status', {
    headers: { 'user-agent': UA, accept: 'text/event-stream', 'x-vqd-accept': '1', 'x-vqd-4': c?.vqd || '' },
  });
  const vqd = r.headers.get('x-vqd-4');
  if (!vqd) throw new Error('duck.ai session unavailable');
  vqdCache.set(key, { vqd, model, ts: Date.now() });
  return vqd;
}

export function resetDuckSession(key) {
  vqdCache.delete(key);
}

/** Chat via duck.ai SSE stream. Returns { text, model }. Throws on failure so caller can fall back. */
export async function duckChat(key, messages, modelId) {
  const vqd = await getVqd(key, modelId);
  const r = await fetch('https://duckduckgo.com/duckchat/v1/chat', {
    method: 'POST',
    headers: {
      'user-agent': UA,
      accept: 'text/event-stream',
      'content-type': 'application/json',
      'x-vqd-4': vqd,
      'x-fe-version': 'ser_20250603_389b1a1',
      referer: 'https://duckduckgo.com/',
      origin: 'https://duckduckgo.com',
    },
    body: JSON.stringify({ model: modelId, messages }),
  });
  if (!r.ok) throw new Error(`duck.ai ${r.status}`);
  const nextVqd = r.headers.get('x-vqd-4') || r.headers.get('x-vqd-headers-1') || '';
  if (nextVqd) vqdCache.set(key, { vqd: nextVqd, model: modelId, ts: Date.now() });

  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    for (const line of buf.split('\n')) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if (payload === '[DONE]') continue;
      try {
        const j = JSON.parse(payload);
        if (j.message && typeof j.message.content === 'string' && j.message.role === 'assistant') text = j.message.content;
        else if (typeof j.content === 'string') text += j.content;
      } catch {}
    }
    buf = buf.slice(buf.lastIndexOf('\n') + 1);
  }
  if (!text) throw new Error('duck.ai empty response');
  return { text: text.trim(), model: modelId };
}

/** Pollinations openai-compatible fallback (no key). Supports vision via data URLs. */
export async function pollinationsChat(messages, { vision = false } = {}) {
  const r = await fetch('https://text.pollinations.ai/openai', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: vision ? 'openai' : 'openai', messages, private: true }),
  });
  if (!r.ok) throw new Error(`pollinations ${r.status}`);
  const j = await r.json().catch(() => null);
  const text = j?.choices?.[0]?.message?.content;
  if (!text) throw new Error('pollinations empty');
  return text.trim();
}

/**
 * Unified chat: duck.ai first (per-chat session), pollinations fallback.
 * messages: [{role:'system'|'user'|'assistant', content}]
 */
export async function chat(sessionKey, messages, modelKey = 'gpt') {
  const modelId = DUCK_MODELS[modelKey]?.id || DUCK_MODELS.gpt.id;
  try {
    return await duckChat(sessionKey, messages, modelId);
  } catch (e1) {
    resetDuckSession(sessionKey);
    try {
      return await duckChat(sessionKey, messages, modelId);
    } catch (e2) {
      const text = await pollinationsChat(messages);
      return { text, model: 'pollinations-openai (duck.ai fallback)' };
    }
  }
}

export async function visionImage(imageBuffer, prompt) {
  const b64 = imageBuffer.toString('base64');
  return pollinationsChat(
    [
      { role: 'system', content: 'You are exwa vision. Describe images accurately and concisely.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt || 'Describe this image.' },
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
        ],
      },
    ],
    { vision: true }
  );
}
