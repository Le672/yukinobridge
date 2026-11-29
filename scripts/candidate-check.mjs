import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

// Read-only business checks. Credentials never enter the report or command line.
const base = new URL(process.env.YUKINOBRIDGE_CHECK_URL ?? 'http://127.0.0.1:5701');
if (base.username || base.password || base.search || base.hash || !['http:', 'https:'].includes(base.protocol)) throw new Error('Use a credential-free HTTP(S) base URL');
const token = process.env.YUKINOBRIDGE_API_TOKEN, expected = process.env.YUKINOBRIDGE_EXPECTED_SELF_ID;
const bot = process.env.YUKINOBRIDGE_CHECK_BOT ?? 'main';
if (!token || !expected || !/^[\w-]{1,48}$/.test(bot) || !/^[1-9]\d+$/.test(expected)) throw new Error('Set API token, expected QQ identity and a valid bot id');
async function action(name) {
  const echo = randomUUID(), started = performance.now();
  const response = await fetch(new URL(`/onebot/${bot}`, base), { method: 'POST', signal: AbortSignal.timeout(25000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: name, params: {}, echo }) });
  const body = await response.json();
  if (!response.ok || body.echo !== echo || body.status !== 'ok') return { ok: false, retcode: body.retcode, durationMs: Math.round(performance.now() - started) };
  return { ok: true, data: body.data, durationMs: Math.round(performance.now() - started) };
}
const health = await fetch(new URL('/healthz', base), { signal: AbortSignal.timeout(5000) });
const [status, login, capabilities] = await Promise.all(['get_status', 'get_login_info', 'yukinobridge.get_capabilities'].map(action));
const report = { checkedAt: new Date().toISOString(), kind: 'read-only-business-probe', commit: process.env.YUKINOBRIDGE_COMMIT ?? null,
  imageDigest: process.env.YUKINOBRIDGE_IMAGE_DIGEST ?? null, bot, processAlive: health.ok,
  qqOnline: status.ok && status.data?.online === true, identityMatches: login.ok && String(login.data?.user_id) === expected,
  capabilities: capabilities.ok ? { backend: capabilities.data.backend, realAccountVerified: capabilities.data.realAccountVerified,
    implementedActions: capabilities.data.implementedActions } : null,
  timingsMs: { status: status.durationMs, login: login.durationMs, capabilities: capabilities.durationMs },
  pending: ['real receive/send', 'media playback/download hashes', 'session restore', 'Core and sidecar receive state', 'one real news schedule'] };
const output = JSON.stringify(report, null, 2) + '\n';
if (process.argv[2]) await writeFile(process.argv[2], output, { flag: 'wx' });
console.log(output);
if (!report.processAlive || !report.qqOnline || !report.identityMatches) process.exitCode = 1;
