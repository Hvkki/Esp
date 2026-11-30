import { json, checkPassword, makeSessionCookie } from '../lib/http.js';

export async function POST(request) {
  let body = {};
  try {
    body = await request.json();
  } catch {}
  if (!checkPassword(body.password)) {
    await new Promise((r) => setTimeout(r, 700)); // slow down guessing
    return json({ error: 'wrong password' }, 401);
  }
  return json({ ok: true }, 200, { 'set-cookie': makeSessionCookie() });
}
