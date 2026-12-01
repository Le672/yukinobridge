import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../dist/config.js';
import { YukinoBridgeServer } from '../dist/server.js';
import { Logger } from '../dist/log.js';

assert.notEqual(process.getuid?.(), 0, 'the runtime must use a non-root user');
assert.equal((await stat('/usr/bin/ping')).mode & 0o6000, 0, 'ping must not require setuid or setgid');
execFileSync('ping', ['-c', '1', '-W', '2', '127.0.0.1'], { stdio: 'pipe', timeout: 5000 });
const directory = await mkdtemp(join(tmpdir(), 'yukinobridge-container-'));
const variable = 'YUKINOBRIDGE_CONTAINER_SMOKE_KEY';
const signingVariable = 'YUKINOBRIDGE_CONTAINER_SMOKE_SIGNING_TOKEN';
process.env[variable] = randomBytes(32).toString('base64');
process.env[signingVariable] = randomBytes(24).toString('hex');
const apiToken = randomBytes(24).toString('hex'), adminToken = randomBytes(24).toString('hex');
const server = new YukinoBridgeServer(configSchema.parse({ port: 0, database: join(directory, 'bridge.sqlite'),
  apiToken, adminToken,
  bots: [{ id: 'offline', selfId: 12345, type: 'qq', assemblyPath: '/app/native/qq/YukinoBridge.QQ.dll',
    dataDirectory: join(directory, 'accounts'), sessionKeyEnv: variable, autoLogin: false, mediaRoots: [],
    signServerProtocol: 'lagrange-v2', signServerUrl: 'https://reserved.invalid/api/sign/sec-sign', signServerTokenEnv: signingVariable }],
}), new Logger(true));
try {
  const { port } = await server.start();
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  const readiness = async token => fetch(`http://127.0.0.1:${port}/admin/readiness`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await readiness(apiToken)).status, 401);
  const offline = await readiness(adminToken);
  assert.equal(offline.status, 503);
  assert.deepEqual(await offline.json(), { ready: false, bots: [{ id: 'offline', online: false, identityMatches: false, ready: false }] });
  const auth = await (await fetch(`http://127.0.0.1:${port}/admin/bots/offline/auth`, { headers: { Authorization: `Bearer ${adminToken}` } })).json();
  assert.equal(auth.state, 'offline'); assert.equal(auth.diagnostics, null); assert.equal(auth.qrImage, undefined);
  const request = { action: 'get_status', echo: { test: 'container' } };
  const response = await server.runtime.call('offline', request);
  assert.deepEqual(response.data, { online: false, good: false }); assert.deepEqual(response.echo, request.echo);
  const driver = server.runtime.drivers.get('offline');
  assert.equal((await driver.manage('restart')).state, 'offline');
  assert.equal((await server.runtime.call('offline', { action: 'get_status' })).retcode, 0);
  assert.ok(!JSON.stringify(server.runtime.summary()).includes(process.env[variable]));
  assert.ok(!JSON.stringify(server.runtime.summary()).includes(process.env[signingVariable]));
  console.log('Container smoke passed: non-root ping, health, admin readiness, V2 driver offline IPC, SQLite and restart. No QQ login attempted.');
} finally {
  await server.close(); delete process.env[variable]; delete process.env[signingVariable]; await rm(directory, { recursive: true, force: true });
}
