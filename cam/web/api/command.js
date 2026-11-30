import { json, unauthorized, isUser } from '../lib/http.js';
import { kvGet, kvSet, now } from '../lib/store.js';

const SIZES = ['QVGA', 'VGA', 'SVGA', 'XGA', 'HD', 'SXGA', 'UXGA', 'FHD', 'QXGA', 'QSXGA'];
const PHOTO_SIZES = ['HD', 'UXGA', 'FHD', 'QXGA', 'QSXGA'];

// Whitelisted live settings and their allowed numeric ranges.
const CONFIG = {
  quality: [4, 63],
  brightness: [-2, 2],
  contrast: [-2, 2],
  saturation: [-2, 2],
  sharpness: [-2, 2],
  hmirror: [0, 1],
  vflip: [0, 1],
  awb: [0, 1],
  wb_mode: [0, 4],
  aec: [0, 1],
  aec_value: [0, 1200],
  agc: [0, 1],
  agc_gain: [0, 30],
  ae_level: [-2, 2],
  live_interval: [0, 2000],
};

function clean(body) {
  switch (body.type) {
    case 'photo': {
      const res = PHOTO_SIZES.includes(body.res) ? body.res : 'QSXGA';
      const q = Math.min(30, Math.max(4, Math.round(Number(body.q) || 8)));
      return { type: 'photo', res, q };
    }
    case 'config': {
      const out = { type: 'config', set: {} };
      if (SIZES.includes(body.set?.framesize)) out.set.framesize = body.set.framesize;
      for (const [k, [lo, hi]] of Object.entries(CONFIG)) {
        const v = body.set?.[k];
        if (v === undefined) continue;
        const n = Math.round(Number(v));
        if (Number.isFinite(n)) out.set[k] = Math.min(hi, Math.max(lo, n));
      }
      return Object.keys(out.set).length ? out : null;
    }
    case 'reboot':
      return { type: 'reboot' };
    default:
      return null;
  }
}

export async function POST(request) {
  if (!isUser(request)) return unauthorized();
  let body = {};
  try {
    body = await request.json();
  } catch {}
  const cmd = clean(body);
  if (!cmd) return json({ error: 'bad command' }, 400);

  const seq = Math.max(((await kvGet('seq')) || 0) + 1, now()); // time-based, always increasing
  const cmds = ((await kvGet('cmds')) || []).filter((c) => now() - c.at < 120_000).slice(-15);
  cmds.push({ ...cmd, seq, at: now() });
  await Promise.all([kvSet('seq', seq, 604800), kvSet('cmds', cmds, 300)]);
  return json({ ok: true, seq });
}
