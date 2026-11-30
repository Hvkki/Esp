import { json, unauthorized, isUser } from '../lib/http.js';
import { kvGet, kvSet, now } from '../lib/store.js';

export async function GET(request) {
  if (!isUser(request)) return unauthorized();
  await kvSet('dash', now(), 300); // tells the device that someone is around -> fast polling
  const [dev, cmds, frame] = await Promise.all([kvGet('dev'), kvGet('cmds'), kvGet('frameMeta')]);
  const seen = dev?.seen || 0;
  return json({
    now: now(),
    online: seen > 0 && now() - seen < 20_000,
    seen,
    status: dev?.status || null,
    pending: Array.isArray(cmds) ? cmds.length : 0,
    frame: frame || null,
  });
}
