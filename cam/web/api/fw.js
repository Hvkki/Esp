import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { json, unauthorized, isUser } from '../lib/http.js';

// Serves the prebuilt firmware images to the flash page. The images contain the Wi-Fi password and the
// device token, so they are only handed out to a signed-in dashboard user.
const FILES = { 'octal.bin': 'octal.bin', 'quad.bin': 'quad.bin' };

export async function GET(request) {
  if (!isUser(request)) return unauthorized();
  const f = new URL(request.url).searchParams.get('f') || '';
  const m = /^(octal|quad)\.(json|bin)$/.exec(f);
  if (!m) return json({ error: 'bad file' }, 400);
  if (m[2] === 'json') {
    return json({
      name: 'ESP-CAM',
      version: '1.0.0',
      new_install_prompt_erase: false,
      builds: [{ chipFamily: 'ESP32-S3', parts: [{ path: `/api/fw?f=${m[1]}.bin`, offset: 0 }] }],
    });
  }
  try {
    const buf = await readFile(path.join(process.cwd(), 'fw', FILES[f]));
    return new Response(buf, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'private, no-store' } });
  } catch {
    return json({ error: 'firmware image not deployed' }, 404);
  }
}
