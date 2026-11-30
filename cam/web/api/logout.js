import { json, clearSessionCookie } from '../lib/http.js';

export async function POST() {
  return json({ ok: true }, 200, { 'set-cookie': clearSessionCookie() });
}
