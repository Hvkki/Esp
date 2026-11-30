import { put } from '@vercel/blob';
import { json, isDevice, readJpeg } from '../../lib/http.js';
import { kvSet, now } from '../../lib/store.js';
import { touchDevice, syncReply } from '../../lib/device.js';

// Device -> server: a high-quality still. Stored in the private Blob store.
export async function POST(request) {
  if (!isDevice(request)) return json({ error: 'unauthorized' }, 401);
  const { buf, error } = await readJpeg(request);
  if (error) return json({ error }, 400);

  const w = Number(request.headers.get('x-w') || 0);
  const h = Number(request.headers.get('x-h') || 0);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');
  const name = `photos/${stamp}_${w}x${h}.jpg`;
  await put(name, buf, {
    access: 'private',
    contentType: 'image/jpeg',
    addRandomSuffix: false,
    allowOverwrite: true,
  });
  await Promise.all([kvSet('lastPhoto', { name, at: now(), bytes: buf.length }, 3600), touchDevice(request)]);
  return json({ ...(await syncReply(request)), name });
}
