import { unauthorized, isUser } from '../lib/http.js';
import { kvGet, kvSet, now } from '../lib/store.js';

// Long-poll: returns the newest live frame as image/jpeg as soon as one newer than ?after=<id> exists.
// If none shows up within WAIT_MS it answers 204 (the browser asks again straight away).
// Holding the request instead of answering "nothing yet" removes one round trip per frame.
const WAIT_MS = 2500;
const TICK_MS = 25;
const noContent = () => new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function GET(request) {
  if (!isUser(request)) return unauthorized();
  const url = new URL(request.url);
  const after = Number(url.searchParams.get('after') || 0);
  kvSet('watch', now(), 30);  // a viewer is here: the board keeps streaming (not awaited: saves a round trip)

  const deadline = now() + WAIT_MS;
  for (;;) {
    const meta = await kvGet('frameMeta');  // small read; the big JPEG is fetched only when it is newer
    if (meta && meta.id > after) break;
    if (now() >= deadline) return noContent();
    await sleep(TICK_MS);
  }
  const frame = await kvGet('frame');
  if (!frame || !frame.b64 || !(frame.id > after)) return noContent();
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
