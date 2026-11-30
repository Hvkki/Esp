import { list } from '@vercel/blob';
import { json, unauthorized, isUser } from '../lib/http.js';

// Lists stored photos, newest first. Names look like photos/2026-11-30T15-40-12Z_2592x1944.jpg
export async function GET(request) {
  if (!isUser(request)) return unauthorized();
  const out = [];
  let cursor;
  do {
    const page = await list({ prefix: 'photos/', limit: 200, cursor });
    for (const b of page.blobs) {
      const m = /photos\/(.+)_(\d+)x(\d+)\.jpg$/.exec(b.pathname);
      out.push({
        name: b.pathname,
        size: b.size,
        w: m ? Number(m[2]) : 0,
        h: m ? Number(m[3]) : 0,
        at: b.uploadedAt,
      });
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor && out.length < 1000);
  out.sort((a, b) => (a.name < b.name ? 1 : -1));
  return json({ photos: out });
}
