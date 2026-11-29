import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../dist/config.js';
import { YukinoBridgeServer } from '../dist/server.js';
import { Logger } from '../dist/log.js';

assert.notEqual(process.getuid?.(), 0, 'the runtime must use a non-root user');
const directory = await mkdtemp(join(tmpdir(), 'yukinobridge-container-'));
const variable = 'YUKINOBRIDGE_CONTAINER_SMOKE_KEY';
process.env[variable] = randomBytes(32).toString('base64');
const server = new YukinoBridgeServer(configSchema.parse({ port: 0, database: join(directory, 'bridge.sqlite'),
  apiToken: randomBytes(24).toString('hex'), adminToken: randomBytes(24).toString('hex'),
  bots: [{ id: 'offline', selfId: 12345, type: 'qq', assemblyPath: '/app/native/qq/YukinoBridge.QQ.dll',
    dataDirectory: join(directory, 'accounts'), sessionKeyEnv: variable, autoLogin: false, mediaRoots: [] }],
}), new Logger(true));
try {
  const { port } = await server.start();
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  const request = { action: 'get_status', echo: { test: 'container' } };
  const response = await server.runtime.call('offline', request);
  assert.deepEqual(response.data, { online: false, good: false }); assert.deepEqual(response.echo, request.echo);
  const driver = server.runtime.drivers.get('offline');
  assert.equal((await driver.manage('restart')).state, 'offline');
  assert.equal((await server.runtime.call('offline', { action: 'get_status' })).retcode, 0);
  assert.ok(!JSON.stringify(server.runtime.summary()).includes(process.env[variable]));
  console.log('Container smoke passed: non-root, health, real .NET offline IPC, SQLite and restart. No QQ login attempted.');
} finally {
  await server.close(); delete process.env[variable]; await rm(directory, { recursive: true, force: true });
}
