// Small helpers shared by all API routes.
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';

const COOKIE = 'cam_session';
const SESSION_DAYS = 30;

export function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra },
  });
}

export const unauthorized = () => json({ error: 'unauthorized' }, 401);

function safeEqual(a, b) {
  // Compare hashes so length differences do not leak and timingSafeEqual never throws.
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

function secret() {
  const s = process.env.SESSION_SECRET;
  if (!s) throw new Error('SESSION_SECRET is not set');
  return s;
}

export function checkPassword(pw) {
  const expected = process.env.DASHBOARD_PASSWORD;
  return !!expected && safeEqual(pw ?? '', expected);
}

export function makeSessionCookie() {
  const exp = Date.now() + SESSION_DAYS * 86400_000;
  const mac = createHmac('sha256', secret()).update(String(exp)).digest('base64url');
  const value = `${exp}.${mac}`;
  return `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`;
}

export const clearSessionCookie = () =>
  `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

export function isUser(request) {
  const raw = request.headers.get('cookie') || '';
  const m = raw.split(/;\s*/).find((c) => c.startsWith(COOKIE + '='));
  if (!m) return false;
  const [exp, mac] = m.slice(COOKIE.length + 1).split('.');
  if (!exp || !mac || Number(exp) < Date.now()) return false;
  const want = createHmac('sha256', secret()).update(exp).digest('base64url');
  return safeEqual(mac, want);
}

export function isDevice(request) {
  const h = request.headers.get('authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const expected = process.env.DEVICE_TOKEN;
  return !!expected && !!token && safeEqual(token, expected);
}

// Vercel rejects request bodies above 4.5 MB, so stay clearly below it.
export const MAX_BODY = 4_200_000;

export async function readJpeg(request) {
  const buf = Buffer.from(await request.arrayBuffer());
  if (buf.length < 200 || buf.length > MAX_BODY) return { error: `bad size ${buf.length}` };
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return { error: 'not a JPEG' };
  return { buf };
}
