// POST /.netlify/functions/ai-chat (also reachable as /api/ai/chat)
// Body: {messages:[{role:'user'|'assistant'|'system', content}...]} → {reply}
// Stateless per invocation: history is carried client-side, as with the
// self-hosted server. Rate limiting here is per-isolate and approximate.
import { CORS, json, gemChat, authorized } from './_gemini-lib.mjs';

const buckets = new Map();
function rateLimited(identity) {
  const now = Date.now(), win = 60000, max = 20;
  let arr = buckets.get(identity);
  if (!arr) { arr = []; buckets.set(identity, arr); }
  while (arr.length && now - arr[0] > win) arr.shift();
  if (arr.length >= max) return true;
  arr.push(now);
  if (buckets.size > 5000) buckets.clear(); // isolate housekeeping
  return false;
}

export const handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only', code: 'method' });
  if (!authorized(event.headers)) return json(403, { error: 'Not authorized', code: 'auth' });

  const identity = event.headers['x-api-key'] || event.headers['X-Api-Key'] || 'anon';
  if (rateLimited(identity))
    return json(429, { error: 'Too many AI requests — wait a minute and try again.', code: 'rate' });

  let messages;
  try {
    messages = JSON.parse(event.body || '{}').messages;
  } catch { return json(400, { error: 'Invalid JSON body', code: 'bad_request' }); }
  if (!Array.isArray(messages) || !messages.length || messages.length > 40 ||
      !messages.every(m => m && ['user', 'assistant', 'system'].includes(m.role) && typeof m.content === 'string'))
    return json(400, { error: 'Send {messages:[{role,content},...]} (max 40, roles user/assistant/system)', code: 'bad_request' });

  const r = await gemChat(messages);
  return r.ok ? json(200, { reply: r.reply }) : json(r.status, { error: r.friendly, code: r.code });
};
