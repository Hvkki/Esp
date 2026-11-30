import { unauthorized, isUser } from '../lib/http.js';
import { kvGet, kvSet, now } from '../lib/store.js';

// Returns the newest live frame as image/jpeg, or 204 when nothing newer than ?after=<id> exists.
export async function GET(request) {
  if (!isUser(request)) return unauthorized();
  const url = new URL(request.url);
  const after = Number(url.searchParams.get('after') || 0);
  const [frame] = await Promise.all([kvGet('frame'), kvSet('watch', now(), 30)]);
  if (!frame || !frame.b64) return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  if (frame.id === after) return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  return new Response(Buffer.from(frame.b64, 'base64'), {
    headers: {
      'content-type': 'image/jpeg',
      'cache-control': 'no-store',
      'x-frame-id': String(frame.id),
      'x-frame-ts': String(frame.ts),
      'x-frame-w': String(frame.w || 0),
      'x-frame-h': String(frame.h || 0),
    },
  });
}
