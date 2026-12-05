// Shared Gemini helpers for the IVEZONE Netlify functions.
// The API key lives ONLY in Netlify env vars — never in the browser bundle.

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';
const GEMINI_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS) || 8500;
const GEMINI_MAX_OUTPUT_TOKENS = Number(process.env.GEMINI_MAX_OUTPUT_TOKENS) || 800;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-api-key',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Cache-Control': 'no-store',
};

const json = (statusCode, obj) => ({
  statusCode,
  headers: { ...CORS, 'Content-Type': 'application/json' },
  body: JSON.stringify(obj),
});

/** Map [{role,content}] to Gemini's {systemInstruction, contents}. */
function toGeminiContents(messages) {
  const sys = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const contents = messages
    .filter(m => m.role !== 'system')
    .map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
  // Gemini rejects requests ending with a model turn, and empty contents.
  if (!contents.length || contents[contents.length - 1].role === 'model')
    contents.push({ role: 'user', parts: [{ text: '(Continue the conversation.)' }] });
  return { sys: sys || undefined, contents };
}

/** Map any thrown error to {status, code, friendly}. */
function classifyGeminiError(e) {
  const msg = String((e && e.message) || e);
  const status = (e && (e.status ?? e.code)) || 0;
  if (status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(msg) || /(^|\D)429(\D|$)/.test(msg))
    return { status: 429, code: 'quota', friendly: 'IVEbot hit its free-tier quota for now — your message is kept, try again in a minute.' };
  if ((status === 400 && /API.?key/i.test(msg)) || status === 401 || status === 403 || /PERMISSION_DENIED/i.test(msg))
    return { status: 503, code: 'not_configured', friendly: 'IVEbot is not configured right now (server-side AI key). Please contact the admin.' };
  if (/timed? ?out|ETIMEDOUT|abort/i.test(msg))
    return { status: 504, code: 'timeout', friendly: 'IVEbot took too long to answer — please try again.' };
  return { status: 502, code: 'upstream', friendly: 'IVEbot had a hiccup reaching its AI engine — please try again shortly.' };
}

/** One Gemini call with a fast retry inside the serverless timeout budget.
 *  Attempt 2 happens only if attempt 1 failed fast (<2.5s) with an upstream
 *  (5xx/network) error — total wall time stays under ~9.5s (Netlify: 10s). */
const FN_DEADLINE_MS = 9200;

async function gemChat(messages) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { ok: false, status: 503, code: 'not_configured', friendly: 'IVEbot AI is not configured yet.' };
  const { GoogleGenAI } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1beta' } });
  const { sys, contents } = toGeminiContents(messages);
  const t0 = Date.now();
  let last;
  for (let attempt = 1; attempt <= 2; attempt++) {
    last = await once(ai, sys, contents, Math.min(GEMINI_TIMEOUT_MS, FN_DEADLINE_MS - (Date.now() - t0)));
    if (last.ok) return last;
    if (attempt === 1 && last.code === 'upstream' && Date.now() - t0 < 2500) {
      await new Promise(res => setTimeout(res, 400)); // quick second shot on transient 5xx
      continue;
    }
    break;
  }
  return last;
}

async function once(ai, sys, contents, budgetMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), budgetMs);
  try {
    const r = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents,
      config: { systemInstruction: sys, temperature: 0.6, maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS, abortSignal: ac.signal },
    });
    const text = r && r.text;
    if (typeof text !== 'string' || !text.trim()) throw Object.assign(new Error('Gemini returned empty content'), { transient: false });
    return { ok: true, reply: text.trim() };
  } catch (e) {
    const c = classifyGeminiError(e);
    return { ok: false, ...c };
  } finally { clearTimeout(timer); }
}

/** Static portals authenticate with IVE_API_KEY via x-api-key (same as the self-hosted server). */
function authorized(headers) {
  const expected = process.env.IVE_API_KEY;
  if (!expected) return false; // fail closed when unset
  return (headers['x-api-key'] || headers['X-Api-Key'] || '') === expected;
}

export { GEMINI_MODEL, CORS, json, toGeminiContents, classifyGeminiError, gemChat, authorized };
