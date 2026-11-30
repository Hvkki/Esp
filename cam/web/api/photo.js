import { get, del } from '@vercel/blob';
import { json, unauthorized, isUser } from '../lib/http.js';

const VALID = /^photos\/[0-9TZ-]+_\d+x\d+\.jpg$/;

async function sharpOrNull() {
  try {
    return (await import('sharp')).default;
  } catch {
    return null;
  }
}

// GET /api/photo?name=photos/..jpg[&w=480][&dl=1]  -> the photo (optionally a thumbnail / forced download)
export async function GET(request) {
  if (!isUser(request)) return unauthorized();
  const url = new URL(request.url);
  const name = url.searchParams.get('name') || '';
  if (!VALID.test(name)) return json({ error: 'bad name' }, 400);

  const res = await get(name, { access: 'private' });
  if (!res || res.statusCode !== 200) return json({ error: 'not found' }, 404);

  const headers = {
    'content-type': 'image/jpeg',
    // File names are unique and never overwritten, so the browser may cache them for good.
    'cache-control': 'private, max-age=31536000, immutable',
  };
  if (url.searchParams.get('dl')) {
    headers['content-disposition'] = `attachment; filename="${name.split('/').pop()}"`;
  }

  const w = Number(url.searchParams.get('w') || 0);
  if (w > 0 && w <= 1600) {
    const sharp = await sharpOrNull();
    if (sharp) {
      const input = Buffer.from(await new Response(res.stream).arrayBuffer());
      const out = await sharp(input).rotate().resize({ width: w, withoutEnlargement: true }).jpeg({ quality: 72 }).toBuffer();
      return new Response(out, { headers });
    }
  }
  return new Response(res.stream, { headers });
}

export async function DELETE(request) {
  if (!isUser(request)) return unauthorized();
  const name = new URL(request.url).searchParams.get('name') || '';
  if (!VALID.test(name)) return json({ error: 'bad name' }, 400);
  await del(name);
  return json({ ok: true });
}
