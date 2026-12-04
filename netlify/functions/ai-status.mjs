// GET /.netlify/functions/ai-status (also reachable as /api/ai/status)
// Tells the portal whether the backend has a Gemini key configured.
import { GEMINI_MODEL, CORS, json, authorized } from './_gemini-lib.mjs';

export const handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (!authorized(event.headers)) return json(403, { error: 'Not authorized', code: 'auth' });
  return json(200, { available: !!process.env.GEMINI_API_KEY, model: GEMINI_MODEL, provider: 'gemini' });
};
