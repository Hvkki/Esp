import { json, isDevice } from '../../lib/http.js';
import { touchDevice, syncReply } from '../../lib/device.js';

// Device -> server heartbeat while idle: reports status, gets commands + next poll interval.
export async function POST(request) {
  if (!isDevice(request)) return json({ error: 'unauthorized' }, 401);
  await touchDevice(request);
  return json(await syncReply(request));
}
