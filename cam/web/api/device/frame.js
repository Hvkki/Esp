import { json, isDevice, readJpeg } from '../../lib/http.js';
import { kvSet, now } from '../../lib/store.js';
import { touchDevice, syncReply } from '../../lib/device.js';

// Device -> server: one live JPEG frame. The reply carries commands and the "keep streaming?" flag,
// so while someone watches no separate polling is needed.
export async function POST(request) {
  if (!isDevice(request)) return json({ error: 'unauthorized' }, 401);
  const { buf, error } = await readJpeg(request);
  if (error) return json({ error }, 400);

  const prev = Number(request.headers.get('x-frame-seq') || 0);
  const id = Math.max(prev, now());
  const meta = {
    id,
    ts: now(),
    w: Number(request.headers.get('x-w') || 0),
    h: Number(request.headers.get('x-h') || 0),
    bytes: buf.length,
  };
  // All storage work in one parallel batch: a frame costs one round of Runtime Cache calls.
  const [, , , reply] = await Promise.all([
    kvSet('frame', { ...meta, b64: buf.toString('base64') }, 30),
    kvSet('frameMeta', meta, 30),
    touchDevice(request),
    syncReply(request),
  ]);
  return json(reply);
}
