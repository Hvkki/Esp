// What the device gets back on every upload/poll: pending commands + "is anyone watching".
import { kvGet, kvSet, now } from './store.js';

export const WATCH_WINDOW_MS = 12_000; // viewer considered present for this long after last live request
const DASH_ACTIVE_MS = 120_000; // dashboard open recently -> poll fast
export const FAST_POLL_MS = 2_500;
export const ECO_POLL_MS = 12_000;

export async function touchDevice(request) {
  // Optional status JSON in X-Status (small, ASCII).
  const raw = request.headers.get('x-status');
  if (!raw) {
    // Plain frame: just stamp "seen". One write, no read-modify-write (that doubled the latency of every frame).
    await kvSet('seen', now(), 600);
    return null;
  }
  let status = null;
  if (raw) {
    try {
      status = JSON.parse(raw);
    } catch {}
  }
  const prev = (await kvGet('dev')) || {};
  const dev = { ...prev, seen: now() };
  if (status) dev.status = { ...prev.status, ...status };
  await kvSet('dev', dev, 600);
  return dev;
}

export async function syncReply(request) {
  const ack = Number(request.headers.get('x-ack') || 0);
  const [cmdsRaw, watchTs, dashTs] = await Promise.all([kvGet('cmds'), kvGet('watch'), kvGet('dash')]);
  // Commands older than 2 minutes are dropped so a rebooted device never replays stale ones.
  let cmds = (Array.isArray(cmdsRaw) ? cmdsRaw : []).filter((c) => now() - c.at < 120_000);
  if (ack && cmds.some((c) => c.seq <= ack)) {
    cmds = cmds.filter((c) => c.seq > ack);
    await kvSet('cmds', cmds, 300);
  }
  const watch = !!watchTs && now() - watchTs < WATCH_WINDOW_MS;
  const dashActive = !!dashTs && now() - dashTs < DASH_ACTIVE_MS;
  return {
    ok: true,
    cmds,
    watch,
    interval: dashActive ? FAST_POLL_MS : ECO_POLL_MS,
    t: now(),
  };
}
